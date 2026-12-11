import { defaultDeployment, type HarnessId, hostContainerOf, signInCommandOf } from '@spyria/kernel'

export const hostScriptPath = '/host.sh'

const dockerSocket = '/var/run/docker.sock'
const hostGateway = 'host.docker.internal'

type HostScriptSettings = { deployment: string; origin: string; image?: string | undefined }

const connectOriginOf = (origin: string) => {
  const url = new URL(origin)
  if (url.hostname === 'localhost') url.hostname = hostGateway
  return url.origin
}

export const hostScriptOf = ({ deployment, origin, image }: HostScriptSettings) => {
  const host = hostContainerOf(deployment)
  const isLocalhost = new URL(origin).hostname === 'localhost'
  const steps = [
    "code=''",
    "personal=''",
    "update=''",
    'for argument in "$@"; do',
    '  case "$argument" in',
    '    --personal) personal=--personal ;;',
    '    --update) update=yes ;;',
    '    *) code="$argument" ;;',
    '  esac',
    'done',
    'if [ -z "$code" ] && [ -z "$update" ]; then',
    `  echo 'Copy the command again from Spyria: it carries a one-time code.' >&2`,
    '  exit 1',
    'fi',
    'if ! docker info >/dev/null 2>&1; then',
    `  echo 'Docker is not running. Start Docker, then run the command again.' >&2`,
    '  exit 1',
    'fi',
    '',
    `if docker info -f '{{.SecurityOptions}}' | grep -q rootless; then`,
    `  socket_access="--user 0 -v $XDG_RUNTIME_DIR/docker.sock:${dockerSocket}"`,
    'elif [ "$(uname)" = Darwin ]; then',
    `  socket_access="--group-add 0 -v ${dockerSocket}:${dockerSocket}"`,
    'else',
    `  socket_access="--group-add $(stat -c %g ${dockerSocket}) -v ${dockerSocket}:${dockerSocket}"`,
    'fi',
    `connect_url='${connectOriginOf(origin)}'`,
    '[ -n "$update" ] || connect_url="$connect_url/h/$code"',
    '',
    ...(isLocalhost && !image ? [`docker build -q -t ${host} apps/host >/dev/null`] : []),
    `echo 'Starting the Docker container ${host}. It connects out to ${origin} and opens no port.'`,
    `docker rm -f ${host} >/dev/null 2>&1 || true`,
    `[ -n "$update" ] || docker volume rm ${host} >/dev/null 2>&1 || true`,
    `docker run -d --name ${host} --restart unless-stopped \\`,
    ...(deployment === defaultDeployment ? [] : [`  -e SPYRIA_DEPLOYMENT=${deployment} \\`]),
    '  -e HTTPS_PROXY -e HTTP_PROXY -e NO_PROXY \\',
    '  $socket_access \\',
    ...(isLocalhost ? [`  --add-host ${hostGateway}:host-gateway \\`] : []),
    '  --cap-drop ALL --security-opt no-new-privileges --read-only \\',
    `  -v ${host}:/state \\`,
    `  ${image ?? host} $personal "$connect_url" >/dev/null`,
    `echo 'Done. It shows as Online in Spyria within a few seconds.'`,
  ]
  return [
    '#!/bin/sh',
    'set -eu',
    '',
    'set_up_host() {',
    ...steps.map((step) => (step ? `  ${step}` : step)),
    '}',
    '',
    'set_up_host "$@"',
    '',
  ].join('\n')
}

type HostCommandInput = {
  origin: string
  personal?: boolean
  signIn?: HarnessId
  deployment: string
} & ({ code: string; update?: false } | { code?: undefined; update: true })

export const hostCommandOf = ({ origin, code, personal = false, signIn, deployment, update }: HostCommandInput) =>
  [
    `curl -fsSL ${new URL(origin).origin}${hostScriptPath} | sh -s --`,
    update ? '--update' : code,
    ...(personal ? ['--personal'] : []),
    ...(signIn ? [`&& ${signInCommandOf(signIn, deployment)}`] : []),
  ].join(' ')

export const hostUpdateCommandOf =
  (settings: { deployment: string; origin: string }) => (host: { ownerId: string | null }) =>
    hostCommandOf({ ...settings, personal: host.ownerId !== null, update: true })
