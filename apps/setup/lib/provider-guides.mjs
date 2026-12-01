import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {SetupError} from './config.mjs'
const quote=value=>`'${value.replace(/'/g,"'\\''")}'`

export function hermesLinkScript({sourceRoot,directory}){return {filename:'nesterai-link-existing-hermes.sh',script:`#!/usr/bin/env bash
set -euo pipefail
# Run on the host where your existing Hermes command and home are installed.
# Example: bash nesterai-link-existing-hermes.sh /absolute/path/to/hermes-home
node ${quote(join(sourceRoot,'tools/cli/link-hermes.mjs'))} --source ${quote(sourceRoot)} --config ${quote(directory)} --home "\${1:?Pass the absolute path to your existing Hermes home}"
`}}
export function providerGuide(provider){
 if(!['attendee','huly','hermes'].includes(provider))throw new SetupError('unsupported_provider','Choose Attendee, Huly or Hermes.',404)
 const title={attendee:'meeting recorder',huly:'Huly project board',hermes:'existing Hermes coding runtime'}[provider]
 return {filename:`nesterai-${provider}-agent-setup.md`,guide:`# Set up the ${title} on a server or cloud

Use this as an implementation brief for a deployment agent. Ask the operator for the host, cloud/region, domain, budget and existing resources before creating paid resources or changing access. Do not request secrets in chat or include them in scripts, user data, logs or reports.

## Outcome
${provider==='attendee'?'A reachable Attendee API and dashboard, recording storage, transcription, project API key and signed callback into Pod. The supplied Docker installer is a trial stack; production meeting bots require Attendee’s upstream isolated Kubernetes deployment.':provider==='huly'?'A Linux Huly installation plus its separate authenticated Huly MCP service. Use at least 8 GB RAM and configure domain, TLS and storage with the operator.':'Reuse the operator’s Hermes installation and home. Add the Pod bridge from integrations/hermes; do not replace existing profiles, keys, settings or tasks. The bridge must support authenticated GET /v1/setup and project preparation.'}

## Steps
1. Inventory the operator-approved host and existing installations. Keep an inventory of anything created by this deployment.
2. ${provider==='hermes'?'Clone the same reviewed Pod source on the Hermes host. Use tools/cli/link-hermes.mjs with --source, --config and the explicitly selected existing --home. The setup.py initializer preserves existing files. Keep the bridge bound to loopback and run it as a supervised service behind a private authenticated HTTPS route.':'Install Docker with Compose and Git on the chosen Linux host. Copy the Pod deploy/providers/'+provider+'.sh script there and run it with prepare. Then complete its generated private settings before running start.'}
3. ${provider==='attendee'?'Configure AWS-compatible recording storage using the upstream supported settings and a transcription provider. Create and verify an Attendee account, then create a project and API key. Do not reuse NesterAI’s AI account as a transcription credential.':provider==='huly'?'Complete Huly’s interactive domain/storage setup. Create the workspace and automation account. Keep the MCP bearer key separate from the Huly account token.':'Give the bridge its installation-scoped key and current project registry. A detected Hermes CLI alone does not establish Pod compatibility. If using a remote host, configure repository mounts and paths for that host before connecting projects.'}
4. Expose only the intended authenticated service through HTTPS. Keep database, Redis, raw service ports and the Pod setup console private. Verify connectivity from the Pod Docker services, not just the operator’s browser.
5. Return to Pod’s setup flow and choose Connect an existing service. Enter credentials directly into its private fields. ${provider==='attendee'?'Create bot.state_change delivery to the exact callback shown by Pod, copy its signing secret, test the API, then enable the meeting assistant.':provider==='huly'?'Discover and map the board tools, including live email/project/action access checks, then verify the connection.':'Verify and link the Hermes bridge. Pod validates its bridge contract from the coordinator container when applying the link.'}
6. Link an approved project and verify its knowledge base, NesterAI context and Hermes Kanban board. Do not submit work, join a meeting or change memberships as a connectivity test.
7. Report addresses, resource identities, running-service checks and outstanding tasks without secrets. A live permitted meeting or approved coding assignment remains a separate acceptance test.

## Recovery
Keep provider data, settings, source pins and credentials across retries. Reconcile an uncertain cloud creation by its stable client token before retrying. Never delete unrelated infrastructure or overwrite an existing Hermes home.
`}
}
export async function attendeeAwsScript(sourceRoot){
 const provider=await readFile(join(sourceRoot,'deploy/providers/attendee.sh'),'utf8')
 const encoded=Buffer.from(provider).toString('base64')
 const userData=`#!/bin/bash
set -euo pipefail
umask 077
exec > /var/log/nesterai-attendee-prepare.log 2>&1
. /etc/os-release
[ "$ID" = ubuntu ] && [ "$VERSION_ID" = 24.04 ] || { echo 'An Ubuntu 24.04 AMI is required.'; exit 1; }
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y docker.io docker-compose-v2 git ca-certificates
systemctl enable --now docker
install -d -m 700 /opt/nesterai-providers
printf '%s' '${encoded}' | base64 --decode > /opt/nesterai-attendee-setup.sh
chmod 700 /opt/nesterai-attendee-setup.sh
NESTERAI_PROVIDER_DIRECTORY=/opt/nesterai-providers bash /opt/nesterai-attendee-setup.sh prepare
echo 'Preparation complete. Configure /opt/nesterai-providers/attendee/source/.env privately, then run the script with start. Account, transcription, HTTPS and signed Pod callback setup remain.'
`
 if(Buffer.byteLength(userData)>16000)throw new SetupError('cloud_script_too_large','Use the provider script and cloud-agent guide on an existing server.')
 return {filename:'nesterai-attendee-aws.sh',script:`#!/usr/bin/env bash
set -euo pipefail
umask 077
# AWS Docker trial. Does not configure production bot isolation.
# Requires your authenticated AWS CLI and an operator-approved Ubuntu 24.04 amd64 AMI,
# instance type, subnet, existing security group and SSH key pair in AWS_REGION.
# No credentials are embedded. Do not place secrets in EC2 user data.
mode="\${1:-plan}"
case "$mode" in plan|create) ;; *) echo 'Usage: bash nesterai-attendee-aws.sh plan|create' >&2; exit 2;; esac
task_dir="\${NESTERAI_AWS_PLAN_DIRECTORY:-$PWD/.nesterai-attendee-aws}"
mkdir -p "$task_dir"
user_data_temp="$(mktemp "$task_dir/user-data.XXXXXX")"
cat > "$user_data_temp" <<'NESTERAI_USER_DATA'
${userData}NESTERAI_USER_DATA
mv "$user_data_temp" "$task_dir/user-data.sh"
python3 - "$task_dir/client-token" <<'NESTERAI_LAUNCH_TOKEN'
import fcntl, os, pathlib, sys, tempfile, uuid
path = pathlib.Path(sys.argv[1])
with open(str(path) + '.lock', 'a+') as lock:
 fcntl.flock(lock, fcntl.LOCK_EX)
 if path.exists():
  uuid.UUID(path.read_text().strip())
 else:
  descriptor, temporary = tempfile.mkstemp(prefix='launch-token-', dir=path.parent)
  with os.fdopen(descriptor, 'w') as output:
   output.write(str(uuid.uuid4()) + '\\n'); output.flush(); os.fsync(output.fileno())
  os.replace(temporary, path)
NESTERAI_LAUNCH_TOKEN
if [ "$mode" = plan ]; then
 echo 'Prepared user-data.sh and a stable launch token. No AWS resources were created.'
 echo 'Select AWS_REGION, AMI_ID (Ubuntu 24.04 amd64), INSTANCE_TYPE, SUBNET_ID, SECURITY_GROUP_ID and KEY_NAME.'
 echo 'Review the instance cost and existing security group; only allow operator SSH and the intended HTTPS service.'
 echo 'Run create with NESTERAI_CREATE_AWS_INSTANCE=yes when those values are set. Account, storage, transcription, HTTPS and Pod linking remain separate steps.'
 exit 0
fi
[ "\${NESTERAI_CREATE_AWS_INSTANCE:-}" = yes ] || { echo 'Set NESTERAI_CREATE_AWS_INSTANCE=yes to create a billable EC2 instance.' >&2; exit 1; }
: "\${AWS_REGION:?Set AWS_REGION}" "\${AMI_ID:?Select an Ubuntu 24.04 amd64 AMI}" "\${INSTANCE_TYPE:?Select and review the instance type cost}" "\${SUBNET_ID:?Set SUBNET_ID}" "\${SECURITY_GROUP_ID:?Set an existing reviewed security group}" "\${KEY_NAME:?Set an existing SSH key pair}"
aws ec2 run-instances --region "$AWS_REGION" --image-id "$AMI_ID" --instance-type "$INSTANCE_TYPE" --subnet-id "$SUBNET_ID" --security-group-ids "$SECURITY_GROUP_ID" --key-name "$KEY_NAME" --count 1 --metadata-options HttpTokens=required --client-token "$(cat "$task_dir/client-token")" --user-data "file://$task_dir/user-data.sh" --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=nesterai-attendee-trial}]' --query 'Instances[0].InstanceId' --output text
echo 'EC2 launch accepted. Inspect cloud-init completion, then finish private storage, account, transcription, HTTPS and signed callback setup before linking it in Pod.'
`}
}
