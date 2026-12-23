#!/bin/bash
# Let workflows on one branch open a temporary SSH rule, and nothing else.
#   deploy/azure/github-access.sh MTS-Portal/mts-workspace main
# Uses OpenID Connect, so no Azure password is stored in GitHub. The identity
# can edit rules in this one network security group; it cannot read secrets,
# backups or the VM. Needs the Azure and GitHub command lines, both signed in.
set -euo pipefail
repo=${1:?usage: github-access.sh <owner/repo> <branch>}
branch=${2:?usage: github-access.sh <owner/repo> <branch>}
group=rg-mts-portal-prod
# Newer repositories identify themselves by number as well as name, so ask.
subject="$(gh api "repos/$repo/actions/oidc/customization/sub" --jq '.sub_claim_prefix // empty')"
subject="${subject:-repo:$repo}:ref:refs/heads/$branch"
name="github-${repo//\//-}"
credential="branch-${branch//[^a-zA-Z0-9]/-}"
role="MTS deploy SSH rules"

nsg=$(az network nsg show -g "$group" -n nsg-mts-portal --query id -o tsv)
app=$(az ad app list --display-name "$name" --query '[0].appId' -o tsv)
if [ -z "$app" ]; then
  app=$(az ad app create --display-name "$name" --query appId -o tsv)
  az ad sp create --id "$app" --output none
fi
if [ -z "$(az ad app federated-credential list --id "$app" --query "[?name=='$credential'].name" -o tsv)" ]; then
  az ad app federated-credential create --id "$app" --output none --parameters "{
    \"name\": \"$credential\", \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"$subject\", \"audiences\": [\"api://AzureADTokenExchange\"]}"
fi
if [ -z "$(az role definition list --name "$role" --query '[0].id' -o tsv)" ]; then
  az role definition create --output none --role-definition "{
    \"Name\": \"$role\", \"Description\": \"Open and close a temporary SSH rule for a deployment\",
    \"Actions\": [\"Microsoft.Network/networkSecurityGroups/read\",
      \"Microsoft.Network/networkSecurityGroups/securityRules/read\",
      \"Microsoft.Network/networkSecurityGroups/securityRules/write\",
      \"Microsoft.Network/networkSecurityGroups/securityRules/delete\"],
    \"AssignableScopes\": [\"/subscriptions/$(az account show --query id -o tsv)/resourceGroups/$group\"]}"
  sleep 30
fi
principal=$(az ad sp show --id "$app" --query id -o tsv)
az role assignment create --role "$role" --scope "$nsg" --assignee-object-id "$principal" \
  --assignee-principal-type ServicePrincipal --output none

cat <<OUT
In $repo, Settings > Secrets and variables > Actions, add these variables:
  AZURE_CLIENT_ID        $app
  AZURE_TENANT_ID        $(az account show --query tenantId -o tsv)
  AZURE_SUBSCRIPTION_ID  $(az account show --query id -o tsv)
  MTS_HOST               $(az network public-ip show -g "$group" -n pip-mts-portal --query ipAddress -o tsv)
  MTS_HOST_KEY           the ssh-ed25519 line from /etc/ssh/ssh_host_ed25519_key.pub on the VM
and this secret:
  MTS_DEPLOY_KEY         the private half of the key given to setup.sh --deploy-key
OUT
