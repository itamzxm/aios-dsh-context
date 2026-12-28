// Package root entry: the Loader row that carries this package's browser half.
//
// Why this file exists at all: @deepseek-ai/dsh-client-modules publishes a
// package's `dsh.client` bundle only for packages that have a Loader row, keyed
// by the row's resolved package root. This package's real plugins are the four
// subpath rows in cordis.patch.yml (aios-dsh-context/policy and friends), and a
// subpath row is not a package specifier, so it is not scanned. Without a row
// named exactly `aios-dsh-context` the settings page registered by client.js
// never reaches window.__DSH_BOOT__, and the page silently does not exist —
// the switch is live in the host but invisible in the UI.
//
// This entry therefore does nothing on the host side. It exists so the row can
// exist, so the bundle can be published, so the page can mount.
export const name = 'aios-context-client'

/** Intentionally empty: the browser half is the only contribution of this row. */
export function apply() {}
