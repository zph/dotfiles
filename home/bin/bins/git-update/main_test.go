package main

import (
	"errors"
	"testing"
)

// GITUPDATE-017
func TestUseColor(t *testing.T) {
	tests := []struct {
		isTTY   bool
		noColor string
		want    bool
	}{
		{true, "", true},
		{true, "1", false},
		{false, "", false},
		{false, "1", false},
	}
	for _, tc := range tests {
		if got := useColor(tc.isTTY, tc.noColor); got != tc.want {
			t.Errorf("useColor(%v, %q) = %v, want %v", tc.isTTY, tc.noColor, got, tc.want)
		}
	}
}

// GITUPDATE-014
func TestIsYes(t *testing.T) {
	tests := map[string]bool{
		"y\n": true, "yes\n": true, "Y\n": true, " YES \n": true,
		"": false, "\n": false, "n\n": false, "yep\n": false,
	}
	for in, want := range tests {
		if got := isYes(in); got != want {
			t.Errorf("isYes(%q) = %v, want %v", in, got, want)
		}
	}
}

// GITUPDATE-012
func TestFirstCandidate(t *testing.T) {
	has := func(names ...string) func(string) (bool, error) {
		return func(ref string) (bool, error) {
			for _, n := range names {
				if ref == originRefPrefix+n {
					return true, nil
				}
			}
			return false, nil
		}
	}
	tests := []struct {
		exists func(string) (bool, error)
		want   string
	}{
		{has("main", "master"), "main"},
		{has("master"), "master"},
		{has("trunk", "maintenance"), ""},
	}
	for _, tc := range tests {
		got, err := firstCandidate(tc.exists)
		if err != nil || got != tc.want {
			t.Errorf("firstCandidate = %q, %v, want %q", got, err, tc.want)
		}
	}
	boom := errors.New("boom")
	if _, err := firstCandidate(func(string) (bool, error) { return false, boom }); !errors.Is(err, boom) {
		t.Errorf("firstCandidate error = %v, want %v", err, boom)
	}
}

func TestExitCodeString(t *testing.T) {
	tests := map[exitCode]string{exitOK: "ok", exitFailure: "failure", exitUsage: "usage"}
	for code, want := range tests {
		if got := code.String(); got != want {
			t.Errorf("exitCode(%d).String() = %q, want %q", int(code), got, want)
		}
	}
}
