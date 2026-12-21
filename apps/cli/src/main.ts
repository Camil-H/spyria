import { commandsOf } from './command-table.ts'
import { parseFlags } from './flags.ts'
import { cliVersion } from './release.ts'
import { paint, say } from './terminal.ts'

const heading = (text: string) => paint('bold', text)
const usage = `${heading(`spyria ${cliVersion}`)}  install and run Spyria on this machine

${heading('Usage')}
  spyria <command> [flags]

${heading('Commands')}
  setup                     ask the questions, write ~/spyria and start Spyria
                            (--unattended takes flags only)
  setup --cloud aws|azure|gcp
                            write an OpenTofu configuration of the managed services
                            and apply it
  remove --cloud aws|azure|gcp [--keep-backups] [--yes]
                            stop Spyria, delete the runtime hosts it created, then
                            every resource setup made there, the database and
                            its backups included unless --keep-backups, then the
                            OpenTofu state; it waits until the cloud is done (hours on
                            Google Cloud) and picks up where it stopped when run again
  upgrade [version]         back up, then run the given or latest release, going back
                            to the old one if it does not start, and replace this tool
                            with the one of that release
  backup [--keep 7]         dump both databases into backups/, keeping the newest
  restore <file> [--yes]    back up the database it replaces, then restore a dump from
                            backups/ (asks first unless --yes)
  doctor                    check Docker, the services, the server's start check, the
                            disk, the .env mode, its credentials, the published ports
                            and, with direct HTTPS, the certificate
  setup-link                print the link that creates the first workspace
  workspace-link [--note '<who it is for>']
                            on an install serving several organizations, print a link
                            that creates one more workspace, once, within 7 days; its
                            first user becomes the workspace's Admin
  workspace-link --list     list the links printed: pending, used, revoked or expired
  workspace-link --revoke '<link>'
                            revoke a link before it is used
  workspaces                list the workspaces: name, creation date, members, sign-in,
                            plan, machine hours this month and claimed domains, never
                            what is in them
  workspace-remove <id> [--archive <file>]
                            after you type its name, export a workspace (events, files,
                            members) to a file, then erase it and release its domains
  workspace-suspend <id>    after you type its name, sign out a workspace and keep
                            everyone out, stop its runtimes and created hosts, and hold
                            its queued work, erasing nothing
  workspace-resume <id>     turn a suspended workspace back on
  workspace-plan <id> starter|team|enterprise [--runtime-hours <small>,<medium>,<large>]
                            set the plan of a workspace; for enterprise, the runtime
                            hours included each month per host size, or no cap
                            without --runtime-hours
  operator-log              list what was done to workspaces: closed, exported,
                            removed, erased, suspended, turned back on or given a
                            plan, with the archive of each removal
  --cloud aws|azure|gcp     with workspace-link, workspaces, workspace-remove,
                            workspace-suspend, workspace-resume, workspace-plan or
                            operator-log, for an install on that cloud
  compose <arguments>       run docker compose on the install,
                            for example spyria compose logs -f server
  version                   print the version of this tool

${heading('Setup flags')}  each answers a question, which setup then skips
  --name, --hostname, --version, --images, --port
  --https tunnel|direct|proxy
                            tunnel through Cloudflare (the default), direct HTTPS on
                            this machine's ports 80 and 443, or plain HTTP on --port
                            for your own reverse proxy; kept when you set up again
  --google-client-id
  --microsoft-client-id     create to register it with az
  --oidc-issuer, --oidc-client-id
  --mail-from               the from address of Spyria's emails, for example
                            'Spyria <no-reply@example.com>', with SPYRIA_SETUP_SMTP_URL
  --organizations one|several
                            one: a single workspace, the one the setup link creates
                            (the default of a first setup); several: one per
                            organization, from spyria workspace-link; kept when you
                            set up again
  --billing off|stripe      off (the default): every workspace has every feature and no
                            limit; stripe: sell the Starter and Team plans through
                            Stripe, with several organizations only; kept when you set
                            up again
  --stripe-team-monthly-lookup-key, --stripe-team-yearly-lookup-key
                            with --billing stripe, the lookup keys of the Team prices
  --stripe-runtime-small-lookup-key, --stripe-runtime-medium-lookup-key,
  --stripe-runtime-large-lookup-key
                            with --billing stripe, the lookup keys of the metered
                            prices of an hour of each runtime size
  --runtime-hours-small, --runtime-hours-medium, --runtime-hours-large
                            with --billing stripe, the hours of each runtime size a
                            Team workspace includes each month, whatever its seats,
                            such as 40 or 7.5
  --runtime-trial-days      with --billing stripe, the days of those monthly hours the
                            Team trial includes, 7 unless given
  --no-host                 no runtime host on this machine; kept when you set up again
  --host                    turn it back on; once a workspace exists, with the command
                            of Add runtime host
  --no-start                write the files without starting Spyria
  --unattended              ask no question at all

  A workspace's own sign-in provider is chosen in Create a workspace, or later in
  Workspace settings > Single sign-on.

${heading('Cloud setup flags')}  with --cloud
  --region, --project, --subscription, --size
  --bind-hostname yes|no    on AWS and Azure, serve the hostname over HTTPS once its DNS
                            records exist; unattended setup leaves it to a later run
  --open yes|no             open the setup link once HTTPS answers
  --created-hosts <n>       the runtime hosts each workspace may create, 1 unless
                            given, 0 to turn them off; kept when you set up again.
                            Only with Spyria's OpenTofu state kept in the cloud

${heading('Secrets')}
  Secrets are never flags, so they stay out of your shell history and process list:
  setup asks for them, or reads them from
    SPYRIA_SETUP_CLOUDFLARE_TOKEN        tunnel only: Account Cloudflare Tunnel Edit,
                                         Zone DNS Edit, Zone Read
    SPYRIA_SETUP_GOOGLE_CLIENT_SECRET
    SPYRIA_SETUP_MICROSOFT_CLIENT_SECRET
    SPYRIA_SETUP_OIDC_CLIENT_SECRET
    SPYRIA_SETUP_SMTP_URL                smtp:// or smtps:// with its login
    SPYRIA_SETUP_HOST_CLAIM_URL          the command of Add runtime host
    SPYRIA_SETUP_STRIPE_SECRET_KEY       with --billing stripe, sk_ or rk_
    SPYRIA_SETUP_STRIPE_WEBHOOK_SECRET   with --billing stripe, whsec_ of the endpoint
                                         <origin>/api/billing/webhook
  A saved secret is never shown; an empty answer keeps it. A - answer removes a sign-in
  app, or a saved optional answer with --cloud.

${heading('Every command')}
  --folder <path>           default ~/spyria, or the current folder when it holds an
                            install`

const flags = parseFlags(process.argv.slice(2))
const [command] = flags.positionals
const commands = commandsOf(flags, process.argv)
const run = command ? commands[command] : undefined
if (!command && flags.switches.has('version')) console.log(cliVersion)
else if (!run || flags.switches.has('help')) {
  console.log(usage)
  if (command && command !== 'help' && !flags.switches.has('help')) process.exitCode = 2
} else
  try {
    await run()
  } catch (error) {
    say.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
