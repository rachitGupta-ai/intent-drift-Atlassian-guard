#!/usr/bin/env bash
#
# Deploy Intent Drift Guard to the demo development site (spec task 35.1, Req 21.4, 22.2).
#
# The command sequence is the one docs/install.md §2.2 and §2.3 document, in that order:
#
#   npm run build && npm test
#   forge lint
#   forge deploy -e development
#   forge install [--upgrade] --site $DEMO_SITE --product jira       -e development
#   (enable external MCP tools, while the app is still Jira-only — §5.2)
#   forge install [--upgrade] --site $DEMO_SITE --product confluence -e development
#
# Each install works on a fresh site and on one that already has the app. `forge install
# --upgrade` only upgrades an existing installation: on a fresh site it fails with "Could not
# find an installation for the provided Atlassian app", and the first install has to be a plain
# `forge install`. So each product is installed by trying the upgrade first and, only on exactly
# that error, falling back to the plain install. Any other failure ends the run. Both forms pass
# --confirm-scopes and --non-interactive, so neither can stop at a prompt. (Asking
# `forge install list` first would work too, but means parsing a table whose format is not a
# documented interface; the error text of the upgrade is the signal the CLI actually gives.)
#
# Installing a *development* environment on a site prints a "development app to a production
# site" warning. That is expected for the demo site and is not an error.
#
# The order of the two installs is not cosmetic. A known platform bug makes *enabling external MCP
# tools* fail when the app is already connected to both products, so the tools have to be switched
# on while the install is Jira-only. That switch lives in the developer console, which no CLI
# reaches, so this script stops between the two installs and says so rather than racing past the
# one step that cannot be automated. `--mcp-tools-enabled` is how a later run says "already done";
# `--no-mcp-pause` is for a site where MCP is not part of the demo (the non-Rovo judge site of
# spec task 35.3).
#
# Three things are checked before anything is built, because each one fails late and confusingly
# otherwise:
#
#   1. $DEMO_SITE is set and is a bare https host. `forge install` without a site prompts
#      interactively, which in a script means a hang rather than an error.
#   2. app.id in manifest.yml is no longer the committed placeholder. `forge deploy` accepts the
#      placeholder and deploys to nothing you can reach; `forge register` is what fixes it.
#   3. forge and npm are both on PATH.
#
# Nothing here reads, accepts, or prints a credential. The Forge CLI authenticates from its own
# keychain entry or from FORGE_EMAIL / FORGE_API_TOKEN in the environment, which this script never
# touches, never echoes, and does not want as an argument — a credential-shaped option is refused
# rather than ignored, and an unrecognised bare argument is reported without its value in case it
# is one. There is no `set -x` here for the same reason.
#
# Exit codes:
#   0  every step succeeded
#   2  a bad or refused argument
#   3  $DEMO_SITE missing or malformed
#   4  manifest.yml still carries the placeholder app id
#   5  forge or npm is not on PATH
#   6  the external MCP tools step needs acknowledging and there is no terminal to ask on
#   *  the exit code of whichever npm or forge command failed

set -euo pipefail

readonly PLACEHOLDER_APP_ID='ari:cloud:ecosystem::app/00000000-0000-0000-0000-000000000000'
readonly FORGE_ENVIRONMENT='development'
readonly CONSOLE_URL='https://developer.atlassian.com/console/myapps/'

readonly EXIT_USAGE=2
readonly EXIT_SITE=3
readonly EXIT_APP_ID=4
readonly EXIT_TOOLING=5
readonly EXIT_MCP_STEP=6

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "${script_dir}/.." && pwd)"
manifest_path="${repo_root}/manifest.yml"

# ---------------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------------

note() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }

# Every failure is one or more whole lines on stderr, prefixed so it is clearly this script
# talking and not the tool it was about to run.
fail() {
  local code="$1"
  shift
  local line
  for line in "$@"; do
    printf 'deploy-demo: %s\n' "${line}" >&2
  done
  exit "${code}"
}

# Echoes the command, then runs it. `set -e` turns a non-zero exit into the end of the run.
run() {
  printf '    $ %s\n' "$*"
  "$@"
}

# Where install_product keeps a copy of the forge output so it can be searched for the one error
# that selects the fallback. Removed on every exit path.
install_log=''
cleanup() {
  if [ -n "${install_log}" ]; then
    rm -f -- "${install_log}"
  fi
}
trap cleanup EXIT

# Installs the app in one product, whether or not it is already installed there.
#
#   1. `forge install --upgrade` first. It succeeds on an existing installation.
#   2. If it fails with "Could not find an installation", this is a fresh site: run the plain
#      `forge install`. A failure of the plain install is a real failure and ends the run.
#   3. Any other failure of the upgrade (login, network, a bad site) ends the run with forge's own
#      exit code; falling back would only repeat the same failure under a misleading heading.
#
# The forge output is shown as it arrives and also kept in a temporary file for the search in
# step 2. It carries no credential: the CLI does not print its token, and this script passes none.
install_product() {
  local product="$1"
  local status=0

  install_log="$(mktemp)"

  printf '    $ %s\n' "forge install --upgrade --site ${demo_site} --product ${product} -e ${FORGE_ENVIRONMENT} --confirm-scopes --non-interactive"
  # `|| status=...` keeps a failing forge from tripping `set -e` before the output is inspected.
  forge install --upgrade --site "${demo_site}" --product "${product}" -e "${FORGE_ENVIRONMENT}" \
    --confirm-scopes --non-interactive 2>&1 | tee "${install_log}" || status="${PIPESTATUS[0]}"

  if [ "${status}" -eq 0 ]; then
    return 0
  fi

  if ! grep -Eiq 'could not find an installation' "${install_log}"; then
    exit "${status}"
  fi

  note "    No existing ${product} installation on this site: running the first install instead."
  run forge install --site "${demo_site}" --product "${product}" -e "${FORGE_ENVIRONMENT}" \
    --confirm-scopes --non-interactive
}

usage() {
  cat <<'USAGE'
Usage: DEMO_SITE=<your-site>.atlassian.net scripts/deploy-demo.sh [options]

Builds, tests, lints, deploys, and installs Intent Drift Guard on the development environment
of one site, in the order docs/install.md documents.

Options:
  --mcp-tools-enabled   External MCP tools are already enabled for this app; do not pause
                        between the Jira and Confluence installs.
  --no-mcp-pause        Skip the external MCP tools step altogether. For a site where the MCP
                        endpoint is not part of the demo.
  -h, --help            Show this message.

Environment:
  DEMO_SITE             The site to install on, e.g. your-site.atlassian.net. Required.

Credentials are the Forge CLI's business: it reads its own stored login, or FORGE_EMAIL and
FORGE_API_TOKEN from the environment. This script accepts no credential as an argument and
prints none.
USAGE
}

# ---------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------

mcp_tools_enabled=0
skip_mcp_pause=0

# An argument is only ever echoed back when it is shaped like an option name. Anything else could
# be a token someone typed in the wrong place, and the error message is not the place to publish
# it (Req 22.4).
safe_name() {
  local value="$1"
  if [ "${#value}" -le 32 ] && printf '%s' "${value}" | grep -Eq '^--?[A-Za-z0-9][A-Za-z0-9.-]*$'; then
    printf '%s' "${value}"
  else
    printf '%s' '<not shown>'
  fi
}

for argument in "$@"; do
  case "${argument}" in
    -h | --help)
      usage
      exit 0
      ;;
    --mcp-tools-enabled)
      mcp_tools_enabled=1
      ;;
    --no-mcp-pause)
      skip_mcp_pause=1
      ;;
    *)
      # The name only, with any `=value` dropped before the comparison or the message.
      option_name="${argument%%=*}"
      if printf '%s' "${option_name}" |
        grep -Eiq '(token|password|passwd|secret|credential|apikey|api-key|auth|pat)'; then
        fail "${EXIT_USAGE}" \
          "'$(safe_name "${option_name}")' is refused: this script takes no credential." \
          'The Forge CLI authenticates itself from its own stored login, or from FORGE_EMAIL and FORGE_API_TOKEN in the environment. A credential passed as an argument is visible to every process on the machine and is kept in shell history.'
      fi
      fail "${EXIT_USAGE}" \
        "unknown option '$(safe_name "${option_name}")'." \
        'Run with --help to see the supported options.'
      ;;
  esac
done

# ---------------------------------------------------------------------------
# Guard: $DEMO_SITE
# ---------------------------------------------------------------------------

demo_site_raw="${DEMO_SITE:-}"

if [ -z "${demo_site_raw}" ]; then
  fail "${EXIT_SITE}" \
    'DEMO_SITE is not set, so there is no site to install on.' \
    'Set it to the bare host of your development site, for example:' \
    '    export DEMO_SITE=your-site.atlassian.net' \
    'It is the --site value of both forge install commands. Without it the Forge CLI would stop and ask, which in a script is a hang rather than an error.'
fi

case "${demo_site_raw}" in
  http://*)
    fail "${EXIT_SITE}" \
      'DEMO_SITE must be an https host, not an http one.' \
      'Use the bare host form, for example your-site.atlassian.net.'
    ;;
esac

# The value is never echoed: a malformed one may be a URL carrying `user:password@`, and this
# message would then publish it. The variable name is enough to act on.
demo_site="${demo_site_raw#https://}"
demo_site="${demo_site%/}"

case "${demo_site}" in
  *[!A-Za-z0-9.-]*)
    fail "${EXIT_SITE}" \
      'DEMO_SITE is not a bare site host.' \
      'It must look like your-site.atlassian.net: no path, no port, no embedded credentials, no query string. (The value itself is not printed here, in case it carries one.)'
    ;;
esac

case "${demo_site}" in
  *.*) : ;;
  *)
    fail "${EXIT_SITE}" \
      'DEMO_SITE does not look like a host name.' \
      'It must be the full host, for example your-site.atlassian.net.'
    ;;
esac

# ---------------------------------------------------------------------------
# Guard: the app id is registered
# ---------------------------------------------------------------------------

if [ ! -f "${manifest_path}" ]; then
  fail "${EXIT_APP_ID}" \
    "no manifest at ${manifest_path}." \
    'Run this script from the repository, as scripts/deploy-demo.sh.'
fi

app_id="$(
  sed -n -E 's|^[[:space:]]*id:[[:space:]]*(ari:cloud:ecosystem::app/[0-9a-fA-F-]+).*$|\1|p' \
    "${manifest_path}" | head -n 1
)"

if [ -z "${app_id}" ]; then
  fail "${EXIT_APP_ID}" \
    'could not read app.id from manifest.yml.' \
    'The first `id: ari:cloud:ecosystem::app/...` line is what forge deploy targets. Run `forge register` to have the CLI write it.'
fi

if [ "${app_id}" = "${PLACEHOLDER_APP_ID}" ]; then
  fail "${EXIT_APP_ID}" \
    'manifest.yml still carries the placeholder app id.' \
    "    ${PLACEHOLDER_APP_ID}" \
    'That placeholder keeps the committed manifest schema-valid; it identifies no app. Deploying with it does not reach anything you can install. Register first:' \
    '    forge register        # rewrites app.id in manifest.yml' \
    '    git diff manifest.yml # confirm the id changed' \
    'Then run this script again. See docs/install.md §2.1.'
fi

# ---------------------------------------------------------------------------
# Guard: tooling
# ---------------------------------------------------------------------------

if ! command -v npm >/dev/null 2>&1; then
  fail "${EXIT_TOOLING}" \
    'npm is not on PATH.' \
    'Install Node 24 or later, which brings npm with it.'
fi

if ! command -v forge >/dev/null 2>&1; then
  fail "${EXIT_TOOLING}" \
    'forge is not on PATH.' \
    'Install the Forge CLI with `npm install -g @forge/cli`, then `forge login`.'
fi

# ---------------------------------------------------------------------------
# Deploy
# ---------------------------------------------------------------------------

note "Deploying Intent Drift Guard to ${demo_site} (${FORGE_ENVIRONMENT})"
note "  app id: ${app_id}"
note "  repo:   ${repo_root}"

cd "${repo_root}"

step '1/5  Build and test'
run npm run build
run npm test

step '2/5  Manifest lint'
run forge lint

step '3/5  Deploy'
run forge deploy -e "${FORGE_ENVIRONMENT}"

step '4/5  Install in Jira'
install_product jira

# ---------------------------------------------------------------------------
# The one step no CLI reaches
# ---------------------------------------------------------------------------

step '5/5  Install in Confluence'

if [ "${skip_mcp_pause}" -eq 1 ]; then
  note '    External MCP tools step skipped (--no-mcp-pause).'
  note '    If you want the MCP endpoint later, enable the tools on a Jira-only install:'
  note '    uninstall Confluence, switch them on, then install Confluence again.'
elif [ "${mcp_tools_enabled}" -eq 1 ]; then
  note '    External MCP tools already enabled (--mcp-tools-enabled); continuing.'
elif [ -t 0 ]; then
  note '    Before Confluence is connected, enable external MCP tools for this app.'
  note "    ${CONSOLE_URL} -> your app -> Rovo agents and tools -> enable external tools."
  note '    This has to happen now: with both products connected, enabling them fails'
  note '    (docs/install.md §2.3, §5.2).'
  printf '    Press Enter when the tools are enabled, or Ctrl-C to stop here: '
  read -r _acknowledged
else
  fail "${EXIT_MCP_STEP}" \
    'the app is installed in Jira and the next step is not a command.' \
    "Enable external MCP tools now, at ${CONSOLE_URL} -> your app -> Rovo agents and tools." \
    'It has to be done while the app is Jira-only: with Confluence already connected, enabling them fails (docs/install.md §2.3, §5.2).' \
    'Then finish with either of:' \
    "    forge install --site ${demo_site} --product confluence -e ${FORGE_ENVIRONMENT} --confirm-scopes" \
    '    scripts/deploy-demo.sh --mcp-tools-enabled' \
    'Or pass --no-mcp-pause if the MCP endpoint is not part of this demo.'
fi

install_product confluence

# ---------------------------------------------------------------------------
# What is left to do by hand
# ---------------------------------------------------------------------------

note ''
note "Installed in Jira and Confluence on ${demo_site} (${FORGE_ENVIRONMENT})."
note ''
note 'Next:'
note '  1. npm run seed -- --site '"${demo_site}"'   # demo project IDG and space IDGDEMO'
note '  2. tsx scripts/smoke-demo.ts --site '"${demo_site}"'   # verify the write-backs'
note '  3. Admin page: add the protected-area glob **/auth/** that scene 3 blocks on.'
note '  4. Jira: a second project administrator, so scene 4 has an approver who is not the requester.'
note '  5. Confluence: restrict the refund-windows appendix page, for scene 5.'
note ''
note 'The first install on a site is a plain forge install; this script falls back to it when the'
note 'upgrade finds nothing to upgrade. After any later scope change, run forge deploy and then'
note 'this script again (or forge install --upgrade per product): a scope addition is a major'
note 'version bump and a deploy alone does not pick it up.'
