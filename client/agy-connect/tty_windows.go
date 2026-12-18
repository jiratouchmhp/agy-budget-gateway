//go:build windows

package main

import (
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

var (
	modKernel32                    = syscall.NewLazyDLL("kernel32.dll")
	procGetConsoleMode             = modKernel32.NewProc("GetConsoleMode")
	procSetConsoleMode             = modKernel32.NewProc("SetConsoleMode")
	procGetConsoleScreenBufferInfo = modKernel32.NewProc("GetConsoleScreenBufferInfo")
)

const (
	winEnableProcessedInput           = 0x0001
	winEnableLineInput                = 0x0002
	winEnableEchoInput                = 0x0004
	winEnableVirtualTerminalOutput    = 0x0004
	winEnableProcessedOutput          = 0x0001
)

type winCoord struct {
	X int16
	Y int16
}

type winSmallRect struct {
	Left   int16
	Top    int16
	Right  int16
	Bottom int16
}

type winConsoleScreenBufferInfo struct {
	Size              winCoord
	CursorPosition    winCoord
	Attributes        uint16
	Window            winSmallRect
	MaximumWindowSize winCoord
}

func isTerminalFile(f *os.File) bool {
	if f == nil {
		return false
	}
	var mode uint32
	r1, _, _ := procGetConsoleMode.Call(f.Fd(), uintptr(unsafe.Pointer(&mode)))
	if r1 != 0 {
		return true
	}
	fi, err := f.Stat()
	if err != nil {
		return false
	}
	return (fi.Mode() & os.ModeCharDevice) != 0
}

func getTerminalSize(f *os.File) (cols, rows int) {
	if f != nil {
		var info winConsoleScreenBufferInfo
		r1, _, _ := procGetConsoleScreenBufferInfo.Call(f.Fd(), uintptr(unsafe.Pointer(&info)))
		if r1 != 0 {
			c := int(info.Window.Right - info.Window.Left + 1)
			r := int(info.Window.Bottom - info.Window.Top + 1)
			if c > 0 && r > 0 {
				return c, r
			}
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

// enableRawMode configures Windows console input for unbuffered single-key reads and
// enables ANSI virtual terminal processing on stdout, returning an idempotent restore func.
func enableRawMode(in, out *os.File) (func(), error) {
	var origInMode, origOutMode uint32
	var haveIn, haveOut bool

	if in != nil {
		if r1, _, _ := procGetConsoleMode.Call(in.Fd(), uintptr(unsafe.Pointer(&origInMode))); r1 != 0 {
			haveIn = true
			newInMode := (origInMode &^ (winEnableLineInput | winEnableEchoInput)) | winEnableProcessedInput
			_, _, _ = procSetConsoleMode.Call(in.Fd(), uintptr(newInMode))
		}
	}
	if out != nil {
		if r1, _, _ := procGetConsoleMode.Call(out.Fd(), uintptr(unsafe.Pointer(&origOutMode))); r1 != 0 {
			haveOut = true
			newOutMode := origOutMode | winEnableProcessedOutput | winEnableVirtualTerminalOutput
			_, _, _ = procSetConsoleMode.Call(out.Fd(), uintptr(newOutMode))
		}
	}

	var once sync.Once
	restore := func() {
		once.Do(func() {
			if haveIn && in != nil {
				_, _, _ = procSetConsoleMode.Call(in.Fd(), uintptr(origInMode))
			}
			if haveOut && out != nil {
				_, _, _ = procSetConsoleMode.Call(out.Fd(), uintptr(origOutMode))
			}
		})
	}
	return restore, nil
}

func watchTerminalResize(_ chan<- os.Signal) func() {
	return func() {}
}
