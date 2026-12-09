APP_NAME      := MeetingRecorder
BUNDLE_ID     := dev.local.MeetingRecorder
AGENT_LABEL   := $(BUNDLE_ID).agent
# Any code-signing identity works; a stable one keeps macOS privacy permissions across rebuilds.
SIGN_IDENTITY ?= Developer ID Application: Fundraise Up Inc. (67H7R3K56N)
CONFIG        ?= release

BUILD_DIR     := build
APP_BUNDLE    := $(BUILD_DIR)/$(APP_NAME).app
INSTALL_DIR   ?= $(HOME)/Applications
INSTALLED_APP := $(INSTALL_DIR)/$(APP_NAME).app
GUI_DOMAIN    := gui/$(shell id -u)
LOG_FILE      := $(HOME)/Library/Logs/$(APP_NAME)/$(APP_NAME).log

.PHONY: all build install uninstall restart stop status logs diagnose record-start record-stop clean

all: build

## Compile, assemble the .app bundle and sign it. The icon (an Icon Composer document) needs Xcode's actool.
build:
	swift build -c $(CONFIG) --arch arm64
	@set -e; \
	BIN="$$(swift build -c $(CONFIG) --arch arm64 --show-bin-path)/$(APP_NAME)"; \
	rm -rf "$(APP_BUNDLE)"; \
	mkdir -p "$(APP_BUNDLE)/Contents/MacOS" "$(APP_BUNDLE)/Contents/Resources" "$(APP_BUNDLE)/Contents/Library/LaunchAgents"; \
	cp "$$BIN" "$(APP_BUNDLE)/Contents/MacOS/$(APP_NAME)"; \
	cp Resources/Info.plist "$(APP_BUNDLE)/Contents/Info.plist"; \
	cp "Resources/$(AGENT_LABEL).plist" "$(APP_BUNDLE)/Contents/Library/LaunchAgents/"; \
	xcrun actool Resources/AppIcon.icon --compile "$(APP_BUNDLE)/Contents/Resources" \
		--platform macosx --target-device mac --minimum-deployment-target 14.4 --app-icon AppIcon \
		--output-partial-info-plist "$(BUILD_DIR)/AppIcon-Info.plist" \
		--output-format human-readable-text --errors --warnings | grep -v -e "^/" -e "compilation-results" || true; \
	test -s "$(APP_BUNDLE)/Contents/Resources/Assets.car" || { echo "actool did not compile the icon" >&2; exit 1; }; \
	codesign --force --options runtime --timestamp=none \
		--entitlements Resources/$(APP_NAME).entitlements \
		--sign "$(SIGN_IDENTITY)" "$(APP_BUNDLE)"; \
	codesign --verify --strict "$(APP_BUNDLE)"
	@echo "Built and signed $(APP_BUNDLE)"

## Install into ~/Applications, register the login agent and (re)start it.
install: build stop
	mkdir -p "$(INSTALL_DIR)"
	rm -rf "$(INSTALLED_APP)"
	ditto "$(APP_BUNDLE)" "$(INSTALLED_APP)"
	open "$(INSTALLED_APP)"
	@sleep 2
	@$(MAKE) --no-print-directory status

## Stop every running instance (a clean exit, so launchd does not restart it).
stop:
	@-pkill -TERM -x $(APP_NAME) 2>/dev/null; \
	for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -x $(APP_NAME) >/dev/null || break; sleep 0.5; done; \
	pgrep -x $(APP_NAME) >/dev/null && pkill -KILL -x $(APP_NAME) || true

## Restart the running agent (e.g. after a crash loop was throttled).
restart:
	launchctl kickstart -k $(GUI_DOMAIN)/$(AGENT_LABEL)

status:
	@launchctl print $(GUI_DOMAIN)/$(AGENT_LABEL) 2>/dev/null | grep -E '^\s*(state|pid|last exit code|runs) =' || echo "Login agent is not loaded"
	@pgrep -lx $(APP_NAME) || echo "$(APP_NAME) is not running"

logs:
	tail -n 100 -f "$(LOG_FILE)"

## Show which processes use the microphone and how the app classifies them.
diagnose:
	"$(INSTALLED_APP)/Contents/MacOS/$(APP_NAME)" --diagnose

record-start:
	"$(INSTALLED_APP)/Contents/MacOS/$(APP_NAME)" --command start

record-stop:
	"$(INSTALLED_APP)/Contents/MacOS/$(APP_NAME)" --command stop

## Remove the login agent and the installed app. Recordings and settings are kept.
uninstall: stop
	-"$(INSTALLED_APP)/Contents/MacOS/$(APP_NAME)" --unregister-agent
	rm -rf "$(INSTALLED_APP)"

clean:
	rm -rf .build "$(BUILD_DIR)"
