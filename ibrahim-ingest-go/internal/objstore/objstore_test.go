package objstore

import (
	"context"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"ibrahim-ingest-go/internal/config"
)

// Opt-in: OBJSTORE_TEST_ENDPOINT=http://localhost:9000 (docker-compose MinIO, ibrahim/ibrahim-secret).
func TestPutAgainstMinIO(t *testing.T) {
	endpoint := os.Getenv("OBJSTORE_TEST_ENDPOINT")
	if endpoint == "" {
		t.Skip("OBJSTORE_TEST_ENDPOINT not set")
	}
	c, err := New(&config.Config{S3Endpoint: endpoint, S3AccessKey: "ibrahim", S3SecretKey: "ibrahim-secret", S3Bucket: "ibrahim-test"})
	if err != nil || c == nil {
		t.Fatal(err)
	}
	if err := c.Put(context.Background(), "telemetry-dlq/go-test/a b+c.ndjson.gz", []byte("hello"), "application/x-ndjson+gzip"); err != nil {
		t.Fatal(err)
	}
}

func TestRegion(t *testing.T) {
	if Region("", "https://s3.eu-west-2.amazonaws.com") != "eu-west-2" || Region("", "http://localhost:9000") != "us-east-1" {
		t.Fatal("region")
	}
}

type capture struct{ auth string }

func (c *capture) RoundTrip(r *http.Request) (*http.Response, error) {
	c.auth = r.Header.Get("Authorization")
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
}

// The expected value is what @smithy/signature-v4 (the AWS SDK's signer) produces for
// the same request at the same instant.
func TestSignatureMatchesAWSSDK(t *testing.T) {
	nowFunc = func() time.Time { return time.Date(2026, 10, 23, 1, 2, 3, 0, time.UTC) }
	defer func() { nowFunc = time.Now }()
	c, _ := New(&config.Config{S3Endpoint: "http://localhost:9000", S3AccessKey: "ibrahim", S3SecretKey: "ibrahim-secret", S3Bucket: "ibrahim-test"})
	rt := &capture{}
	c.http = &http.Client{Transport: rt}
	if err := c.Put(context.Background(), "telemetry-dlq/go-test/a b+c.ndjson.gz", []byte("hello"), "application/x-ndjson+gzip"); err != nil {
		t.Fatal(err)
	}
	want := "AWS4-HMAC-SHA256 Credential=ibrahim/20261023/us-east-1/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=0682b345e9a8d6f8a21d0cf8cec6eedbceb29d2d10bf12db02feaabb51096799"
	if rt.auth != want {
		t.Fatalf("got  %s\nwant %s", rt.auth, want)
	}
}
