//go:build !unix

package main

import "os"

func notifyCAReloadSignal(_ chan<- os.Signal) {}
