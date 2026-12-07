# The macOS app lives in macos/ (its own Makefile), the transcription worker in worker/.

APP_TARGETS   := build install uninstall restart stop status logs diagnose record-start record-stop clean
INSTALLED_BIN := $(HOME)/Applications/MeetingRecorder.app/Contents/MacOS/MeetingRecorder

.PHONY: all $(APP_TARGETS) worker worker-test transcribe

all: build

$(APP_TARGETS):
	@$(MAKE) --no-print-directory -C macos $@

## Run the transcription worker locally on http://127.0.0.1:8787 (Ctrl-C stops it).
worker: worker/node_modules
	cd worker && npm run dev

worker/node_modules: worker/package.json worker/package-lock.json
	cd worker && npm install
	@touch $@

## Unit tests and type check of the worker.
worker-test: worker/node_modules
	cd worker && npm test && npm run typecheck

## Send one recording to the worker now: make transcribe FILE="$$HOME/CallRecordings/2026-12/....m4a"
transcribe:
	@test -n "$(FILE)" || { echo 'Usage: make transcribe FILE=/path/to/recording.m4a'; exit 64; }
	"$(INSTALLED_BIN)" --transcribe "$(FILE)"
