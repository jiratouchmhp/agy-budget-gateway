//go:build unix

package main

import (
	"os"
	"os/signal"
	"syscall"
)

func notifyCAReloadSignal(ch chan<- os.Signal) {
	signal.Notify(ch, syscall.SIGHUP)
}
