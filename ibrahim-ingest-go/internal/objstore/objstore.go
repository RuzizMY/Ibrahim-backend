// Package objstore is the one S3 call the telemetry worker makes: PutObject, for the
// dead-letter queue. It speaks S3 directly (path-style, AWS Signature V4) against the
// platform's S3_* configuration — the same bucket and layout `src/lib/storage.ts` uses —
// so the module needs no AWS SDK for a single request type.
package objstore

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"ibrahim-ingest-go/internal/config"
)

// nowFunc is the signing clock (a test pins it).
var nowFunc = time.Now

type Client struct {
	endpoint *url.URL
	bucket   string
	region   string
	access   string
	secret   string
	http     *http.Client

	bucketOnce sync.Once
}

// New returns nil when S3 is not configured (the same test as storage.ts s3Configured).
func New(cfg *config.Config) (*Client, error) {
	if cfg.S3Endpoint == "" || cfg.S3AccessKey == "" || cfg.S3SecretKey == "" {
		return nil, nil
	}
	u, err := url.Parse(strings.TrimRight(cfg.S3Endpoint, "/"))
	if err != nil {
		return nil, fmt.Errorf("S3_ENDPOINT: %w", err)
	}
	return &Client{
		endpoint: u,
		bucket:   cfg.S3Bucket,
		region:   Region(cfg.S3Region, cfg.S3Endpoint),
		access:   cfg.S3AccessKey,
		secret:   cfg.S3SecretKey,
		http:     &http.Client{Timeout: 60 * time.Second},
	}, nil
}

var awsHost = regexp.MustCompile(`^(?:[^.]+\.)?s3[.-](?:dualstack\.)?([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com(?:\.cn)?$`)

// Region is storage.ts platformS3Region: S3_REGION, else the region in an AWS host, else us-east-1.
func Region(explicit, endpoint string) string {
	if explicit != "" {
		return explicit
	}
	if u, err := url.Parse(endpoint); err == nil {
		if m := awsHost.FindStringSubmatch(u.Hostname()); m != nil {
			return m[1]
		}
	}
	return "us-east-1"
}

// Put uploads one object. A missing bucket is created once and the upload retried,
// as storage.ts ensureBucket does.
func (c *Client) Put(ctx context.Context, key string, body []byte, contentType string) error {
	err := c.do(ctx, http.MethodPut, "/"+c.bucket+"/"+escapeKey(key), body, contentType)
	if err != nil && strings.Contains(err.Error(), "NoSuchBucket") {
		c.bucketOnce.Do(func() { _ = c.do(ctx, http.MethodPut, "/"+c.bucket, nil, "") })
		err = c.do(ctx, http.MethodPut, "/"+c.bucket+"/"+escapeKey(key), body, contentType)
	}
	return err
}

func escapeKey(key string) string {
	parts := strings.Split(key, "/")
	for i, p := range parts {
		parts[i] = uriEncode(p)
	}
	return strings.Join(parts, "/")
}

// uriEncode is SigV4's: unreserved characters stay, everything else is %XX.
func uriEncode(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ('A' <= ch && ch <= 'Z') || ('a' <= ch && ch <= 'z') || ('0' <= ch && ch <= '9') || ch == '-' || ch == '_' || ch == '.' || ch == '~' {
			b.WriteByte(ch)
		} else {
			fmt.Fprintf(&b, "%%%02X", ch)
		}
	}
	return b.String()
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256(key []byte, data string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(data))
	return h.Sum(nil)
}

func (c *Client) do(ctx context.Context, method, path string, body []byte, contentType string) error {
	basePath := strings.TrimRight(c.endpoint.EscapedPath(), "/")
	fullPath := basePath + path
	endpoint := c.endpoint.Scheme + "://" + c.endpoint.Host + fullPath
	req, err := http.NewRequestWithContext(ctx, method, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.ContentLength = int64(len(body))
	now := nowFunc().UTC()
	amzDate := now.Format("20060102T150405Z")
	date := now.Format("20060102")
	payloadHash := sha256Hex(body)
	req.Header.Set("x-amz-date", amzDate)
	req.Header.Set("x-amz-content-sha256", payloadHash)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}

	signed := []string{"host", "x-amz-content-sha256", "x-amz-date"}
	headers := map[string]string{"host": c.endpoint.Host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate}
	if contentType != "" {
		signed = []string{"content-type", "host", "x-amz-content-sha256", "x-amz-date"}
		headers["content-type"] = contentType
	}
	var canonicalHeaders strings.Builder
	for _, h := range signed {
		canonicalHeaders.WriteString(h + ":" + strings.TrimSpace(headers[h]) + "\n")
	}
	signedHeaders := strings.Join(signed, ";")
	canonical := strings.Join([]string{method, fullPath, "", canonicalHeaders.String(), signedHeaders, payloadHash}, "\n")
	scope := date + "/" + c.region + "/s3/aws4_request"
	toSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex([]byte(canonical))
	k := hmacSHA256([]byte("AWS4"+c.secret), date)
	k = hmacSHA256(k, c.region)
	k = hmacSHA256(k, "s3")
	k = hmacSHA256(k, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(k, toSign))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+c.access+"/"+scope+", SignedHeaders="+signedHeaders+", Signature="+signature)

	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(res.Body, 2048))
		return fmt.Errorf("s3 %s %s answered %d: %s", method, path, res.StatusCode, strings.TrimSpace(string(msg)))
	}
	_, _ = io.Copy(io.Discard, res.Body)
	return nil
}
