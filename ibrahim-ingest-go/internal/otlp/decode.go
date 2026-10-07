// Package otlp decodes OTLP protobuf into the OTLP/JSON object shape and encodes the
// export responses.
//
// There is deliberately no second normalizer: the TypeScript ingest decodes with
// protobufjs (`toObject` with longs/bytes as strings, enums as numbers, defaults off)
// and feeds the result to the same functions an OTLP/JSON body goes through. This
// package reproduces that object — camelCase names, fields in field-number order,
// int64 as a decimal string, bytes as base64, only what was on the wire — so
// `telemetry.Normalizer` sees one shape regardless of transport.
//
// The wire format is walked directly against the message descriptors rather than
// unmarshalled into generated structs. That is what keeps the behaviour protobufjs's:
// a zero value that was explicitly encoded is still present, and a string that is not
// valid UTF-8 is repaired instead of failing the whole export.
package otlp

import (
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	metricspb "go.opentelemetry.io/proto/otlp/metrics/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/reflect/protoreflect"

	"ibrahim-ingest-go/internal/jsv"
)

type signalProto struct {
	// `LogsData` and `ExportLogsServiceRequest` are the same message on the wire (one
	// repeated field, number 1), so the data descriptors stand in for the request types
	// without pulling in the generated collector services
	desc protoreflect.MessageDescriptor
	// what the client called it — used in the error a malformed body gets
	requestName string
	// gRPC method path, `/<package>.<Service>/Export`
	GRPCPath string
}

var signals = map[string]signalProto{
	"logs": {
		desc:        (&logspb.LogsData{}).ProtoReflect().Descriptor(),
		requestName: "ExportLogsServiceRequest",
		GRPCPath:    "/opentelemetry.proto.collector.logs.v1.LogsService/Export",
	},
	"traces": {
		desc:        (&tracepb.TracesData{}).ProtoReflect().Descriptor(),
		requestName: "ExportTraceServiceRequest",
		GRPCPath:    "/opentelemetry.proto.collector.trace.v1.TraceService/Export",
	},
	"metrics": {
		desc:        (&metricspb.MetricsData{}).ProtoReflect().Descriptor(),
		requestName: "ExportMetricsServiceRequest",
		GRPCPath:    "/opentelemetry.proto.collector.metrics.v1.MetricsService/Export",
	},
}

// GRPCPath is the full method name of a signal's Export RPC.
func GRPCPath(signal string) string { return signals[signal].GRPCPath }

// InvalidError is a body that is not a valid message for its signal — a client error
// that names itself, never a 500 and never an empty 200.
type InvalidError struct {
	Message string
	Reason  string
}

func (e *InvalidError) Error() string { return e.Message }

// AnyValue nests (arrays of kvlists of arrays…); real payloads stop within a handful of levels
const maxDepth = 100

// Decode turns wire bytes into the OTLP/JSON object shape.
func Decode(signal string, b []byte) (*jsv.Map, error) {
	spec := signals[signal]
	out, err := decodeMessage(spec.desc, b, 0)
	if err != nil {
		return nil, &InvalidError{Message: "Body is not a valid " + spec.requestName, Reason: err.Error()}
	}
	return out, nil
}

type fieldValue struct {
	fd    protoreflect.FieldDescriptor
	value any
}

func decodeMessage(md protoreflect.MessageDescriptor, b []byte, depth int) (*jsv.Map, error) {
	if depth > maxDepth {
		return nil, errors.New("message is nested too deeply")
	}
	fields := md.Fields()
	var values []fieldValue
	slot := func(fd protoreflect.FieldDescriptor) *fieldValue {
		for i := range values {
			if values[i].fd.Number() == fd.Number() {
				return &values[i]
			}
		}
		values = append(values, fieldValue{fd: fd})
		return &values[len(values)-1]
	}

	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			return nil, protowire.ParseError(n)
		}
		b = b[n:]
		fd := fields.ByNumber(num)
		if fd == nil || fd.IsMap() || fd.Kind() == protoreflect.GroupKind {
			if n = protowire.ConsumeFieldValue(num, typ, b); n < 0 {
				return nil, protowire.ParseError(n)
			}
			b = b[n:]
			continue
		}

		if fd.IsList() {
			// a repeated scalar may arrive packed or one element per tag
			if typ == protowire.BytesType && packable(fd.Kind()) {
				packed, n := protowire.ConsumeBytes(b)
				if n < 0 {
					return nil, protowire.ParseError(n)
				}
				b = b[n:]
				s := slot(fd)
				list, _ := s.value.([]any)
				for len(packed) > 0 {
					v, n, err := decodeScalar(fd, wireType(fd.Kind()), packed, depth)
					if err != nil {
						return nil, err
					}
					packed = packed[n:]
					list = append(list, v)
				}
				s.value = list
				continue
			}
			v, n, err := decodeScalar(fd, typ, b, depth)
			if err != nil {
				return nil, err
			}
			b = b[n:]
			s := slot(fd)
			list, _ := s.value.([]any)
			s.value = append(list, v)
			continue
		}

		v, n, err := decodeScalar(fd, typ, b, depth)
		if err != nil {
			return nil, err
		}
		b = b[n:]
		slot(fd).value = v // last one wins
	}

	sort.SliceStable(values, func(i, j int) bool { return values[i].fd.Number() < values[j].fd.Number() })
	out := jsv.NewMapCap(len(values))
	for _, fv := range values {
		if list, isList := fv.value.([]any); fv.fd.IsList() && (!isList || len(list) == 0) {
			continue
		}
		out.Set(fv.fd.JSONName(), fv.value)
	}
	return out, nil
}

func packable(kind protoreflect.Kind) bool {
	switch kind {
	case protoreflect.StringKind, protoreflect.BytesKind, protoreflect.MessageKind, protoreflect.GroupKind:
		return false
	}
	return true
}

func wireType(kind protoreflect.Kind) protowire.Type {
	switch kind {
	case protoreflect.Fixed32Kind, protoreflect.Sfixed32Kind, protoreflect.FloatKind:
		return protowire.Fixed32Type
	case protoreflect.Fixed64Kind, protoreflect.Sfixed64Kind, protoreflect.DoubleKind:
		return protowire.Fixed64Type
	case protoreflect.StringKind, protoreflect.BytesKind, protoreflect.MessageKind:
		return protowire.BytesType
	}
	return protowire.VarintType
}

func decodeScalar(fd protoreflect.FieldDescriptor, typ protowire.Type, b []byte, depth int) (any, int, error) {
	kind := fd.Kind()
	if want := wireType(kind); typ != want {
		return nil, 0, fmt.Errorf("invalid wire type %d for field %s", typ, fd.Name())
	}
	switch typ {
	case protowire.VarintType:
		v, n := protowire.ConsumeVarint(b)
		if n < 0 {
			return nil, 0, protowire.ParseError(n)
		}
		switch kind {
		case protoreflect.BoolKind:
			return v != 0, n, nil
		case protoreflect.EnumKind, protoreflect.Int32Kind:
			return float64(int32(v)), n, nil
		case protoreflect.Sint32Kind:
			return float64(int32(protowire.DecodeZigZag(v & math.MaxUint32))), n, nil
		case protoreflect.Uint32Kind:
			return float64(uint32(v)), n, nil
		case protoreflect.Int64Kind:
			return strconv.FormatInt(int64(v), 10), n, nil
		case protoreflect.Sint64Kind:
			return strconv.FormatInt(protowire.DecodeZigZag(v), 10), n, nil
		}
		return strconv.FormatUint(v, 10), n, nil

	case protowire.Fixed32Type:
		v, n := protowire.ConsumeFixed32(b)
		if n < 0 {
			return nil, 0, protowire.ParseError(n)
		}
		switch kind {
		case protoreflect.FloatKind:
			return float64(math.Float32frombits(v)), n, nil
		case protoreflect.Sfixed32Kind:
			return float64(int32(v)), n, nil
		}
		return float64(v), n, nil

	case protowire.Fixed64Type:
		v, n := protowire.ConsumeFixed64(b)
		if n < 0 {
			return nil, 0, protowire.ParseError(n)
		}
		switch kind {
		case protoreflect.DoubleKind:
			return math.Float64frombits(v), n, nil
		case protoreflect.Sfixed64Kind:
			return strconv.FormatInt(int64(v), 10), n, nil
		}
		// fixed64 nanos exceed 2^53 — a decimal string keeps every digit
		return strconv.FormatUint(v, 10), n, nil
	}

	raw, n := protowire.ConsumeBytes(b)
	if n < 0 {
		return nil, 0, protowire.ParseError(n)
	}
	switch kind {
	case protoreflect.StringKind:
		return strings.ToValidUTF8(string(raw), "�"), n, nil
	case protoreflect.BytesKind:
		// base64 trace/span ids, which normalizeID decodes
		return base64.StdEncoding.EncodeToString(raw), n, nil
	}
	msg, err := decodeMessage(fd.Message(), raw, depth+1)
	return msg, n, err
}

// ---- responses -----------------------------------------------------------------------------

// EncodeResponse builds an `Export*ServiceResponse`. Zero bytes is the valid encoding of
// "everything accepted"; `partial_success` is set only when the normalizer shaped
// records away, which is the OTLP way of saying what the JSON 202 says with `dropped`.
//
// All three responses share one layout: `partial_success = 1`, holding the rejected
// count (int64, field 1) and `error_message` (field 2).
func EncodeResponse(rejected int) []byte {
	if rejected <= 0 {
		return nil
	}
	message := strconv.Itoa(rejected) + " record(s) could not be shaped into a document (a span needs both a trace id and a span id)"
	var partial []byte
	partial = protowire.AppendTag(partial, 1, protowire.VarintType)
	partial = protowire.AppendVarint(partial, uint64(rejected))
	partial = protowire.AppendTag(partial, 2, protowire.BytesType)
	partial = protowire.AppendString(partial, message)

	var out []byte
	out = protowire.AppendTag(out, 1, protowire.BytesType)
	return protowire.AppendBytes(out, partial)
}
