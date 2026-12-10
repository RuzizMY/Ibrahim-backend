// Package deploy embeds what the installer ships: both Helm charts and the ClickHouse
// server configuration. They are embedded from where they already live, so the binary
// can never install a chart that differs from the one in this repository.
package deploy

import "embed"

// `all:` keeps _helpers.tpl — embed skips files starting with "_" or "." otherwise.
//
//go:embed all:helm clickhouse
var Files embed.FS
