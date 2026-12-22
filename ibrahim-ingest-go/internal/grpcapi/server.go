// Package grpcapi is the OTLP/gRPC receiver (`OTEL_EXPORTER_OTLP_PROTOCOL=grpc`) — the
// port of `src/modules/telemetry/otlp-grpc.ts`.
//
// It answers exactly three unary methods, and every one goes through the same
// `telemetry.Service.Accept` the HTTP routes use — same credential resolution, same
// backpressure, same normalizers. Messages pass through gRPC as raw bytes and are decoded
// by `otlp.Decode`, the one decoder the HTTP protobuf path uses, rather than by generated
// stubs, which would be a second opinion on how an OTLP message maps to an object.
//
// Status mapping follows the OTLP/gRPC spec: shedding is UNAVAILABLE (retryable), a bad
// credential UNAUTHENTICATED, a malformed message INVALID_ARGUMENT (not retryable). An
// unexpected failure — Redis unreachable mid-enqueue — is also UNAVAILABLE, because a
// retried export is recoverable and a dropped one is not.
package grpcapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"time"

	"google.golang.org/genproto/googleapis/rpc/errdetails"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	_ "google.golang.org/grpc/encoding/gzip" // incoming gzip is inflated by gRPC itself
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/durationpb"

	"ibrahim-ingest-go/internal/config"
	"ibrahim-ingest-go/internal/jsv"
	"ibrahim-ingest-go/internal/otlp"
	"ibrahim-ingest-go/internal/telemetry"
)

// rawCodec hands message bytes through untouched in both directions. It answers to
// "proto" so a standard OTLP client's `application/grpc+proto` selects it.
type rawCodec struct{}

func (rawCodec) Name() string { return "proto" }

func (rawCodec) Marshal(v any) ([]byte, error) {
	b, ok := v.([]byte)
	if !ok {
		return nil, fmt.Errorf("grpcapi: cannot marshal %T", v)
	}
	return b, nil
}

func (rawCodec) Unmarshal(data []byte, v any) error {
	out, ok := v.(*[]byte)
	if !ok {
		return fmt.Errorf("grpcapi: cannot unmarshal into %T", v)
	}
	// gRPC may reuse the receive buffer once the handler returns
	*out = append((*out)[:0], data...)
	return nil
}

type Server struct {
	grpc *grpc.Server
	// the bound port — differs from the configured one when that was 0
	Port int
}

func toStatus(err error, log *slog.Logger) error {
	var appErr *telemetry.AppError
	if errors.As(err, &appErr) {
		code := codes.Unavailable
		switch {
		case appErr.Status == 401:
			code = codes.Unauthenticated
		case appErr.Status == 403:
			code = codes.PermissionDenied
		case appErr.Status < 500:
			code = codes.InvalidArgument
		}
		return status.Error(code, appErr.Message)
	}
	var invalid *otlp.InvalidError
	if errors.As(err, &invalid) {
		return status.Error(codes.InvalidArgument, invalid.Message)
	}
	log.Error("otlp/grpc export failed", "err", err.Error())
	return status.Error(codes.Unavailable, "Ingest is temporarily unable to accept this export")
}

func exportHandler(svc *telemetry.Service, signal telemetry.Signal, log *slog.Logger) func(context.Context, []byte) ([]byte, error) {
	return func(ctx context.Context, request []byte) ([]byte, error) {
		authorization := ""
		if md, ok := metadata.FromIncomingContext(ctx); ok {
			if values := md.Get("authorization"); len(values) > 0 {
				authorization = values[0]
			}
		}
		result, err := svc.Accept(ctx, telemetry.AcceptInput{
			Authorization: authorization,
			Signal:        signal,
			// gRPC has already inflated a gzip message, so this is the decoded size
			Bytes: len(request),
			Build: func(caller telemetry.Context) ([]*jsv.Map, int, error) {
				payload, err := otlp.Decode(string(signal), request)
				if err != nil {
					return nil, 0, err
				}
				docs, received := svc.OtlpDocs(signal, payload, caller)
				return docs, received, nil
			},
		})
		if err != nil {
			return nil, toStatus(err, log)
		}
		if result.Shed {
			return nil, status.Error(codes.Unavailable, "Ingest queue is saturated — retry shortly")
		}
		if limited := result.Limited; limited != nil {
			// the OTLP/gRPC spec's throttling answer — RESOURCE_EXHAUSTED is retryable only
			// WITH a RetryInfo detail, which carries the same delay HTTP's Retry-After does
			st := status.New(codes.ResourceExhausted, limited.Message)
			delay := time.Duration(limited.RetryAfterSeconds) * time.Second
			if detailed, err := st.WithDetails(&errdetails.RetryInfo{RetryDelay: durationpb.New(delay)}); err == nil {
				st = detailed
			}
			return nil, st.Err()
		}
		return otlp.EncodeResponse(result.Dropped), nil
	}
}

func serviceDesc(path string, export func(context.Context, []byte) ([]byte, error)) *grpc.ServiceDesc {
	// "/<package>.<Service>/Export"
	service := strings.TrimSuffix(strings.TrimPrefix(path, "/"), "/Export")
	return &grpc.ServiceDesc{
		ServiceName: service,
		HandlerType: (*any)(nil),
		Methods: []grpc.MethodDesc{{
			MethodName: "Export",
			Handler: func(_ any, ctx context.Context, decode func(any) error, interceptor grpc.UnaryServerInterceptor) (any, error) {
				var request []byte
				if err := decode(&request); err != nil {
					return nil, err
				}
				if interceptor == nil {
					return export(ctx, request)
				}
				info := &grpc.UnaryServerInfo{FullMethod: path}
				return interceptor(ctx, request, info, func(ctx context.Context, req any) (any, error) {
					return export(ctx, req.([]byte))
				})
			},
		}},
	}
}

// Start binds the receiver. On the dedicated ingest process a receiver that cannot bind
// is a boot failure — this process exists to receive, and half a receiver would look
// healthy to /healthz.
func Start(cfg *config.Config, svc *telemetry.Service, log *slog.Logger) (*Server, error) {
	opts := []grpc.ServerOption{
		grpc.MaxRecvMsgSize(cfg.BodyMaxBytes),
		grpc.ForceServerCodec(rawCodec{}),
	}
	// TLS when both halves are configured; half a keypair was already refused by config
	if cfg.IngestGRPCTLSCert != "" {
		creds, err := credentials.NewServerTLSFromFile(cfg.IngestGRPCTLSCert, cfg.IngestGRPCTLSKey)
		if err != nil {
			return nil, err
		}
		opts = append(opts, grpc.Creds(creds))
	}
	server := grpc.NewServer(opts...)
	for _, signal := range telemetry.Signals {
		path := otlp.GRPCPath(string(signal))
		server.RegisterService(serviceDesc(path, exportHandler(svc, signal, log)), struct{}{})
	}

	listener, err := net.Listen("tcp", net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.IngestGRPCPort)))
	if err != nil {
		return nil, err
	}
	go func() {
		if err := server.Serve(listener); err != nil {
			log.Error("otlp/grpc server stopped", "err", err.Error())
		}
	}()
	return &Server{grpc: server, Port: listener.Addr().(*net.TCPAddr).Port}, nil
}

// Close gives in-flight exports a moment to enqueue; a stuck client does not hold shutdown.
func (s *Server) Close() {
	done := make(chan struct{})
	go func() {
		s.grpc.GracefulStop()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		s.grpc.Stop()
	}
}
