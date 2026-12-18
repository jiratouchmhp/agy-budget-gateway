//go:build darwin || linux

package main

import (
	"bytes"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

type unixWinsize struct {
	Row    uint16
	Col    uint16
	Xpixel uint16
	Ypixel uint16
}

func isTerminalFile(f *os.File) bool {
	if f == nil {
		return false
	}
	fi, err := f.Stat()
	if err != nil {
		return false
	}
	return (fi.Mode() & os.ModeCharDevice) != 0
}

func getTerminalSize(f *os.File) (cols, rows int) {
	if f != nil {
		var ws unixWinsize
		_, _, errno := syscall.Syscall(
			syscall.SYS_IOCTL,
			f.Fd(),
			uintptr(syscall.TIOCGWINSZ),
			uintptr(unsafe.Pointer(&ws)),
		)
		if errno == 0 && ws.Col > 0 && ws.Row > 0 {
			return int(ws.Col), int(ws.Row)
		}
	}
	cols, rows = 100, 32
	if c, err := strconv.Atoi(strings.TrimSpace(os.Getenv("COLUMNS"))); err == nil && c > 20 {
		cols = c
	}
	if r, err := strconv.Atoi(strings.TrimSpace(os.Getenv("LINES"))); err == nil && r > 10 {
		rows = r
	}
	return cols, rows
}

// enableRawMode puts the Unix TTY into non-canonical, no-echo single-byte read mode
// using POSIX stty and returns an idempotent restore function.
func enableRawMode(in, _ *os.File) (func(), error) {
	if in == nil || !isTerminalFile(in) {
		return func() {}, nil
	}

	saveCmd := exec.Command("stty", "-g")
	saveCmd.Stdin = in
	var out bytes.Buffer
	saveCmd.Stdout = &out
	if err := saveCmd.Run(); err != nil {
		return func() {}, err
	}
	savedState := strings.TrimSpace(out.String())
	if savedState == "" {
		return func() {}, nil
	}

	rawCmd := exec.Command("stty", "-icanon", "-echo", "min", "1", "time", "0")
	rawCmd.Stdin = in
	if err := rawCmd.Run(); err != nil {
		return func() {}, err
	}

	var once sync.Once
	restore := func() {
		once.Do(func() {
			restoreCmd := exec.Command("stty", savedState)
			restoreCmd.Stdin = in
			_ = restoreCmd.Run()
		})
	}
	return restore, nil
}

func watchTerminalResize(ch chan<- os.Signal) func() {
	signal.Notify(ch, syscall.SIGWINCH)
	return func() {
		signal.Stop(ch)
	}
}
