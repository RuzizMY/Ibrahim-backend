// Package es is the one Elasticsearch call the telemetry worker makes: `_bulk`.
package es

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type Client struct {
	base string
	http *http.Client
}

func New(esURL string) *Client {
	return &Client{
		base: strings.TrimRight(esURL, "/"),
		// the JS client's default requestTimeout
		http: &http.Client{Timeout: 30 * time.Second},
	}
}

type BulkResult struct {
	Indexed int
	Failed  int
	// "<type>: <reason>" of the first rejected document, "" when none was
	FirstError string
	// P1: positions (in request order) of the documents ES refused, with why — for the DLQ
	Rejected []Rejection
}

type Rejection struct {
	Index int
	Error string
}

// Create bulk-writes documents with `create` actions. `docs` is the NDJSON body, already
// built (action line, document line, …) and `count` the number of documents in it.
//
// `refresh` is left off on purpose — the durable path optimises for throughput.
//
// An error means the whole call failed (ES down, 429, 5xx) and the batch should be
// retried; per-document rejections are counted in the result instead, because a single
// malformed document must not condemn the rest of the batch to be retried forever.
func (c *Client) Create(ctx context.Context, index string, docs []byte, count int) (BulkResult, error) {
	if count == 0 {
		return BulkResult{}, nil
	}
	// only what is read below comes back: without the filter a 5,000-document batch
	// answers with 5,000 item bodies nobody looks at. `status` keeps one entry per item,
	// so a rejected item's position maps back to its document (the DLQ needs it).
	endpoint := c.base + "/" + url.PathEscape(index) + "/_bulk?filter_path=errors,items.*.status,items.*.error.type,items.*.error.reason"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(docs))
	if err != nil {
		return BulkResult{}, err
	}
	req.Header.Set("Content-Type", "application/x-ndjson")
	res, err := c.http.Do(req)
	if err != nil {
		return BulkResult{}, err
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 2048))
		return BulkResult{}, fmt.Errorf("elasticsearch bulk answered %d: %s", res.StatusCode, strings.TrimSpace(string(body)))
	}

	var reply struct {
		Errors bool `json:"errors"`
		Items  []map[string]struct {
			Error *struct {
				Type   string `json:"type"`
				Reason string `json:"reason"`
			} `json:"error"`
		} `json:"items"`
	}
	if err := json.NewDecoder(res.Body).Decode(&reply); err != nil {
		return BulkResult{}, fmt.Errorf("elasticsearch bulk reply: %w", err)
	}
	result := BulkResult{Indexed: count}
	if !reply.Errors {
		return result, nil
	}
	for i, item := range reply.Items {
		for _, action := range item {
			if action.Error == nil {
				continue
			}
			result.Failed++
			reason := action.Error.Reason
			if reason == "" {
				reason = "unknown"
			}
			message := action.Error.Type + ": " + reason
			if result.FirstError == "" {
				result.FirstError = message
			}
			result.Rejected = append(result.Rejected, Rejection{Index: i, Error: message})
		}
	}
	result.Indexed = count - result.Failed
	return result, nil
}
