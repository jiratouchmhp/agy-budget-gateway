//go:build !windows

package main

func newWindowsNamedProfileStore(_, _ string) SecretStore {
	return nil
}
