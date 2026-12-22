# jq.exe on Windows writes CRLF, so a key or value read off its stdout can
# carry a trailing \r. Left in, GO_BUILDCACHE_CONFIG becomes the literal
# variable name GO_BUILDCACHE_CONFIG\r, and go-toolchain's own
# os.Getenv("GO_BUILDCACHE_CONFIG") then finds nothing set.
#
# A real jq.exe is not available here. A wrapper stands in for it: real
# jq's output, with \r appended to every line, the same shape Windows
# produces. export-secrets.sh must still emit clean keys and values through
# it.
sandbox:
	network: false

shared:
	files:
		fakejq: |
			#!/usr/bin/env bash
			exec "$REAL_JQ" "$@" | sed 's/$/\r/'

tests:
	- desc: a key survives a CRLF-emitting jq (Windows jq.exe) intact
	  exit: 0
	  inputs:
		files:
			run.sh: |
				set -uo pipefail
				work="$(mktemp -d)"
				REAL_JQ="$(command -v jq)"
				export REAL_JQ
				mkdir -p "$work/fakebin"
				cp {shared.fakejq} "$work/fakebin/jq"
				chmod +x "$work/fakebin/jq"
				export PATH="$work/fakebin:$PATH"

				export SECRETS='{"GO_BUILDCACHE_CONFIG":"abc123","OTHER_KEY":"xyz"}'
				export GITHUB_ENV="$work/github_env"
				: > "$GITHUB_ENV"
				bash "$SCRIPT"

				grep -q '^GO_BUILDCACHE_CONFIG<<' "$GITHUB_ENV" && echo "KEY_CLEAN=yes" || echo "KEY_CLEAN=no"
				grep -q '^OTHER_KEY<<' "$GITHUB_ENV" && echo "OTHER_KEY_CLEAN=yes" || echo "OTHER_KEY_CLEAN=no"
				grep -Pq '\r' "$GITHUB_ENV" && echo "HAS_CR=yes" || echo "HAS_CR=no"
	  cmd: env SCRIPT="$PWD/secret-server/export-secrets.sh" bash {inputs.run.sh}
	  outputs:
		stdout:
			- "KEY_CLEAN=yes"
			- "OTHER_KEY_CLEAN=yes"
			- "HAS_CR=no"

	# A build step mounts each secret by id, and build-push-action reads each value from the variable of the same name.
	- desc: each secret becomes a NAME=NAME line, and no value is printed
	  cmd: env SECRETS='{"PRIVATE_ORG_REPO_READ":"ghp_value","OTHER_KEY":"other-value"}' bash secret-server/buildkit-secret-envs.sh
	  outputs:
		stdout:
			- "PRIVATE_ORG_REPO_READ=PRIVATE_ORG_REPO_READ"
			- "OTHER_KEY=OTHER_KEY"
		!stdout:
			- "ghp_value"
			- "other-value"

	# The OIDC endpoint rate-limits a run whose jobs start together, and it
	# serves an error page of its own during an incident. Neither answer is
	# JSON. A pipe into jq ends the step with "jq: parse error" and exit 5,
	# which names neither the status nor the body. So the token fetch reads
	# the status itself, reports what arrived, and asks again.
	- desc: a non-JSON answer is retried, and the next answer gives the token
	  exit: 0
	  inputs:
		files:
			fakecurl: |
				#!/usr/bin/env bash
				seen=$(cat "$FAKE_CURL_COUNT" 2>/dev/null || echo 0)
				echo $((seen + 1)) > "$FAKE_CURL_COUNT"
				if [ "$seen" -eq 0 ]; then
					printf '<html>Too Many Requests</html>\n429\n'
				else
					printf '{"value":"the-token"}\n200\n'
				fi
			run.sh: |
				set -uo pipefail
				work="$(mktemp -d)"
				mkdir -p "$work/fakebin"
				cp {inputs.fakecurl} "$work/fakebin/curl"
				chmod +x "$work/fakebin/curl"
				export PATH="$work/fakebin:$PATH"
				export FAKE_CURL_COUNT="$work/count"

				export ACTIONS_ID_TOKEN_REQUEST_URL='https://example.invalid/token?x=1'
				export ACTIONS_ID_TOKEN_REQUEST_TOKEN='request-token'
				export AUDIENCE='https://secrets.example.invalid'

				echo "TOKEN=$(bash "$SCRIPT" 2>"$work/err")"
				grep -q 'HTTP 429' "$work/err" && echo "REPORTED_STATUS=yes" || echo "REPORTED_STATUS=no"
				grep -q 'Too Many Requests' "$work/err" && echo "REPORTED_BODY=yes" || echo "REPORTED_BODY=no"
	  cmd: env SCRIPT="$PWD/secret-server/fetch-oidc-token.sh" bash {inputs.run.sh}
	  outputs:
		stdout:
			- "TOKEN=the-token"
			- "REPORTED_STATUS=yes"
			- "REPORTED_BODY=yes"

	# That is an outage, so the fetch asks again and gets the secrets.
	- desc: a Cloudflare error page from the secret server is retried
	  exit: 0
	  inputs:
		files:
			fakecurl: |
				#!/usr/bin/env bash
				seen=$(cat "$FAKE_CURL_COUNT" 2>/dev/null || echo 0)
				case "$*" in
				*/token*)
					echo $((seen + 1)) > "$FAKE_CURL_COUNT"
					printf '{"value":"tok-%s"}\n200\n' "$((seen + 1))"
					;;
				*"Bearer tok-1 "*) printf 'error code: 1001\n409\n' ;;
				*) printf '{"KEY":"value"}\n200\n' ;;
				esac
			run.sh: |
				set -uo pipefail
				work="$(mktemp -d)"
				mkdir -p "$work/fakebin"
				cp {inputs.fakecurl} "$work/fakebin/curl"
				chmod +x "$work/fakebin/curl"
				export PATH="$work/fakebin:$PATH"
				export FAKE_CURL_COUNT="$work/count"
				export SECRET_SERVER_URL='https://secrets.example.invalid' AUDIENCE='https://secrets.example.invalid'
				export ACTIONS_ID_TOKEN_REQUEST_URL='https://example.invalid/token?x=1' ACTIONS_ID_TOKEN_REQUEST_TOKEN='request-token'
				echo "SECRETS=$(bash "$SCRIPT" 2>"$work/err")"
				grep -q 'error code: 1001' "$work/err" && echo "REPORTED=yes" || echo "REPORTED=no"
	  cmd: env SCRIPT="$PWD/secret-server/fetch-secrets.sh" bash {inputs.run.sh}
	  outputs:
		stdout:
			- 'SECRETS={"KEY":"value"}'
			- "REPORTED=yes"

	# An OIDC token lives for minutes. The server refuses the one from before a long outage.
	- desc: each attempt sends a fresh OIDC token, so a long outage ends in the secrets
	  exit: 0
	  inputs:
		files:
			fakecurl: |
				#!/usr/bin/env bash
				case "$*" in
				*/token*)
					minted=$(($(cat "$STATE/minted" 2>/dev/null || echo 0) + 1))
					echo "$minted" > "$STATE/minted"
					printf '{"value":"tok-%s"}\n200\n' "$minted"
					;;
				*)
					if [ ! -e "$STATE/recovered" ]; then
						touch "$STATE/recovered"
						printf 'error code: 1033\n530\n'
					elif [[ "$*" == *"Bearer tok-1 "* ]]; then
						printf '{"error":"invalid token"}\n401\n'
					else
						printf '{"KEY":"value"}\n200\n'
					fi
					;;
				esac
			run.sh: |
				set -uo pipefail
				STATE="$(mktemp -d)"
				export STATE
				mkdir -p "$STATE/fakebin"
				cp {inputs.fakecurl} "$STATE/fakebin/curl"
				chmod +x "$STATE/fakebin/curl"
				export PATH="$STATE/fakebin:$PATH"
				export SECRET_SERVER_URL='https://secrets.example.invalid' AUDIENCE='https://secrets.example.invalid'
				export ACTIONS_ID_TOKEN_REQUEST_URL='https://example.invalid/token?x=1' ACTIONS_ID_TOKEN_REQUEST_TOKEN='request-token'
				export OIDC_TOKEN='tok-1'
				echo "SECRETS=$(bash "$SCRIPT")"
	  cmd: env SCRIPT="$PWD/secret-server/fetch-secrets.sh" bash {inputs.run.sh}
	  outputs:
		stdout:
			- 'SECRETS={"KEY":"value"}'

	# A refusal is the server's verdict on this caller. Asking again changes nothing.
	- desc: a refusal from the secret server fails at once
	  exit: 1
	  inputs:
		files:
			fakecurl: |
				#!/usr/bin/env bash
				case "$*" in
				*/token*) printf '{"value":"tok"}\n200\n' ;;
				*) printf '{"error":"not entitled"}\n403\n' ;;
				esac
			run.sh: |
				set -uo pipefail
				work="$(mktemp -d)"
				mkdir -p "$work/fakebin"
				cp {inputs.fakecurl} "$work/fakebin/curl"
				chmod +x "$work/fakebin/curl"
				export PATH="$work/fakebin:$PATH"
				export SECRET_SERVER_URL='https://secrets.example.invalid' AUDIENCE='https://secrets.example.invalid'
				export ACTIONS_ID_TOKEN_REQUEST_URL='https://example.invalid/token?x=1' ACTIONS_ID_TOKEN_REQUEST_TOKEN='request-token'
				bash "$SCRIPT"
	  cmd: env SCRIPT="$PWD/secret-server/fetch-secrets.sh" bash {inputs.run.sh}
	  outputs:
		stderr:
			- "HTTP 403"

	# A missing id-token permission is the caller's own mistake. No retry
	# reaches it, so it fails at once and names the permission.
	- desc: a missing id-token permission fails at once
	  exit: 1
	  inputs:
		files:
			run.sh: |
				set -uo pipefail
				unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN
				export AUDIENCE='https://secrets.example.invalid'
				bash "$SCRIPT"
	  cmd: env SCRIPT="$PWD/secret-server/fetch-oidc-token.sh" bash {inputs.run.sh}
	  outputs:
		stderr:
			- "id-token: write"

	# The ordinary case, a real (non-CRLF) jq, must keep working the same way.
	- desc: a key survives an ordinary jq unchanged
	  exit: 0
	  inputs:
		files:
			run.sh: |
				set -uo pipefail
				work="$(mktemp -d)"
				export SECRETS='{"GO_BUILDCACHE_CONFIG":"abc123"}'
				export GITHUB_ENV="$work/github_env"
				: > "$GITHUB_ENV"
				bash "$SCRIPT"
				grep -q '^GO_BUILDCACHE_CONFIG<<' "$GITHUB_ENV" && echo "KEY_CLEAN=yes" || echo "KEY_CLEAN=no"
	  cmd: env SCRIPT="$PWD/secret-server/export-secrets.sh" bash {inputs.run.sh}
	  outputs:
		stdout:
			- "KEY_CLEAN=yes"
