#!/bin/bash
# Create the Azure resources for the MTS Portal VM.
#
#   deploy/azure/provision.sh --admin-ip 203.0.113.7 --ssh-key ~/.ssh/mts.pub --alert-email ops@example.com
#   …the same plus --create    actually create them, which starts billing
#
# Voice calls are open to the same address only, until then.
#
# Without --create it signs in, checks and prints what it would do. It refuses a
# size whose list price is over --budget (US$75 a month unless told otherwise). Ports 80 and
# 443 open to the admin address only; open-public.sh opens them at cutover.
# Needs the Azure CLI, signed in as an Owner of the subscription, and jq.
set -euo pipefail

group=rg-mts-portal-prod vm=vm-mts-portal-01 location=westus2
size=Standard_D2as_v7 disk=64 # 2 vCPUs, 8 GB
budget=75
ip='' key='' alert='' create=no
while [ $# -gt 0 ]; do
  case $1 in
    --admin-ip) ip=$2; shift 2 ;;
    --ssh-key) key=$2; shift 2 ;;
    --alert-email) alert=$2; shift 2 ;;
    --size) size=$2; shift 2 ;;
    --disk) disk=$2; shift 2 ;;
    --budget) budget=$2; shift 2 ;;
    --create) create=yes; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ $ip =~ ^[0-9]+(\.[0-9]+){3}$ ]] || { echo "--admin-ip must be one IPv4 address" >&2; exit 2; }
[ -f "$key" ] && ssh-keygen -l -f "$key" >/dev/null || { echo "--ssh-key must be a public key file" >&2; exit 2; }
[[ $alert == *@* ]] || { echo "--alert-email is missing" >&2; exit 2; }

subscription=$(az account show --query id -o tsv)
# Storage and vault names are global, so derive them from the subscription.
suffix=$(printf '%s' "$subscription$group" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-8)
storage=stmtsportal$suffix vault=kv-mts-portal-$suffix nsg=nsg-mts-portal

# Today's list prices for the parts that cost money whether used or not.
price() { # <filter>: one hourly or monthly price
  curl --silent --show-error --fail --get https://prices.azure.com/api/retail/prices \
    --data-urlencode "\$filter=armRegionName eq '$location' and priceType eq 'Consumption' and $1" |
    jq -r "[.Items[] | select($2) | .retailPrice] | max // empty"
}
case $disk in 32) tier=E4 ;; 64) tier=E6 ;; 128) tier=E10 ;; *) echo "--disk must be 32, 64 or 128" >&2; exit 2 ;; esac
hour=$(price "serviceName eq 'Virtual Machines' and armSkuName eq '$size'" \
  '(.productName | test("Windows") | not) and (.skuName | test("Spot|Low Priority") | not)')
month=$(price "serviceName eq 'Storage' and skuName eq '$tier LRS'" ".meterName == \"$tier LRS Disk\" and (.productName | test(\"^Standard SSD\"))")
address=$(price "serviceName eq 'Virtual Network' and meterName eq 'Standard IPv4 Static Public IP'" true)
[ -n "$hour" ] && [ -n "$month" ] && [ -n "$address" ] || { echo "could not look up today's prices" >&2; exit 1; }
total=$(awk -v h="$hour" -v d="$month" -v a="$address" 'BEGIN {printf "%.2f", h * 730 + d + a * 730}')

cat <<PLAN
Subscription   $(az account show --query name -o tsv)
Group          $group in $location
VM             $vm, $size, Ubuntu 24.04, $disk GB Standard SSD
Public IP      static IPv4
Network        SSH, web and calls from $ip only
Backups        storage account $storage, zone-redundant, 30-day undelete
Secrets        key vault $vault
Alerts         VM down, low memory and spending, to $alert
List price     US\$$total a month; backups, disk operations, traffic over the free
               allowance and tax come on top. Limit: US\$$budget
PLAN
awk -v t="$total" -v b="$budget" 'BEGIN {exit !(t <= b)}' || { echo "that is over the limit" >&2; exit 1; }

free=$(az vm list-usage --location "$location" --query "[?name.value=='cores'].[limit, currentValue]" -o tsv | awk '{print $1 - $2}')
[ "$free" -ge 2 ] || { echo "only $free vCPUs are free in $location" >&2; exit 1; }
blocked=$(az vm list-skus --location "$location" --size "$size" --query "[?name=='$size'].restrictions[?type=='Location'][]" -o tsv)
[ -z "$blocked" ] || { echo "$size is not available to this subscription in $location" >&2; exit 1; }
if [ "$create" = no ]; then
  echo
  echo "Nothing was created. Add --create to create these and start billing."
  exit 0
fi

run() { echo "+ az $1 $2 ${3:-}"; az "$@" --only-show-errors --output none; }
run group create --name "$group" --location "$location"

run network nsg create -g "$group" -n "$nsg"
run network nsg rule create -g "$group" --nsg-name "$nsg" -n admin-ssh --priority 100 \
  --source-address-prefixes "$ip" --destination-port-ranges 22 --protocol Tcp --access Allow
run network nsg rule create -g "$group" --nsg-name "$nsg" -n web --priority 110 \
  --source-address-prefixes "$ip" --destination-port-ranges 80 443 --protocol Tcp --access Allow
# Voice calls: TCP 7881 and UDP 7882 carry the audio.
run network nsg rule create -g "$group" --nsg-name "$nsg" -n calls-udp --priority 120 \
  --source-address-prefixes "$ip" --destination-port-ranges 7882 --protocol Udp --access Allow
run network nsg rule create -g "$group" --nsg-name "$nsg" -n calls-tcp --priority 130 \
  --source-address-prefixes "$ip" --destination-port-ranges 7881 --protocol Tcp --access Allow
run network vnet create -g "$group" -n vnet-mts-portal --address-prefixes 10.20.0.0/24 \
  --subnet-name vm --subnet-prefixes 10.20.0.0/27 --network-security-group "$nsg"
run network public-ip create -g "$group" -n pip-mts-portal --sku Standard --allocation-method Static

capability() { az vm list-skus --location "$location" --size "$size" --query "[?name=='$size'] | [0].capabilities[?name=='$1'].value | [0]" -o tsv; }
sku=server security=()
[ "$(capability CpuArchitectureType)" = Arm64 ] && sku=server-arm64
if [ "$(capability TrustedLaunchDisabled)" = True ]; then
  # The command line asks for Trusted Launch unless told otherwise, and Azure
  # accepts "Standard" only once this free feature is registered.
  security=(--security-type Standard)
  feature() { az feature "$1" --namespace Microsoft.Compute --name UseStandardSecurityType --query properties.state -o tsv --only-show-errors; }
  [ "$(feature show)" = Registered ] || feature register >/dev/null
  until [ "$(feature show)" = Registered ]; do echo "waiting for Azure to allow this size"; sleep 20; done
  run provider register --namespace Microsoft.Compute --wait
fi
run vm create -g "$group" -n "$vm" --size "$size" --image "Canonical:ubuntu-24_04-lts:$sku:latest" \
  --admin-username mtsadmin --ssh-key-values "$key" --assign-identity '[system]' \
  --vnet-name vnet-mts-portal --subnet vm --nsg '' --public-ip-address pip-mts-portal \
  --storage-sku StandardSSD_LRS --os-disk-size-gb "$disk" ${security[@]+"${security[@]}"}
run vm boot-diagnostics enable -g "$group" -n "$vm"
identity=$(az vm show -g "$group" -n "$vm" --query identity.principalId -o tsv)
vm_id=$(az vm show -g "$group" -n "$vm" --query id -o tsv)

run storage account create -g "$group" -n "$storage" --sku Standard_ZRS --kind StorageV2 \
  --min-tls-version TLS1_2 --allow-blob-public-access false --allow-shared-key-access false
# Deleted and overwritten backups stay recoverable for 30 days, and the VM's
# role cannot purge them.
run storage account blob-service-properties update -g "$group" --account-name "$storage" \
  --enable-versioning true --enable-delete-retention true --delete-retention-days 30 \
  --enable-container-delete-retention true --container-delete-retention-days 30
run storage container-rm create -g "$group" --storage-account "$storage" --name pgbackrest
run storage account management-policy create -g "$group" --account-name "$storage" --policy '{"rules":[{"enabled":true,"name":"old-versions","type":"Lifecycle","definition":{"filters":{"blobTypes":["blockBlob"]},"actions":{"version":{"delete":{"daysAfterCreationGreaterThan":60}}}}}]}'

run keyvault create -g "$group" -n "$vault" --location "$location" --enable-rbac-authorization true \
  --enable-purge-protection true --retention-days 90

storage_id=$(az storage account show -g "$group" -n "$storage" --query id -o tsv)
vault_id=$(az keyvault show -g "$group" -n "$vault" --query id -o tsv)
grant() { # <role> <scope> <principal> <type>
  # A new identity can take a minute to be known everywhere.
  for _ in 1 2 3 4 5 6; do
    az role assignment create --role "$1" --scope "$2" --assignee-object-id "$3" --assignee-principal-type "$4" \
      --only-show-errors --output none && echo "+ role $1" && return 0
    sleep 15
  done
  echo "could not assign $1" >&2
  return 1
}
grant "Storage Blob Data Contributor" "$storage_id/blobServices/default/containers/pgbackrest" "$identity" ServicePrincipal
grant "Key Vault Secrets User" "$vault_id" "$identity" ServicePrincipal
grant "Key Vault Secrets Officer" "$vault_id" "$(az ad signed-in-user show --query id -o tsv)" User

run monitor action-group create -g "$group" -n ag-mts-portal --short-name mtsportal --action email operator "$alert"
run monitor metrics alert create -g "$group" -n "VM is down" --scopes "$vm_id" --severity 0 \
  --condition "avg VmAvailabilityMetric < 1" --window-size 5m --evaluation-frequency 1m --action ag-mts-portal
run monitor metrics alert create -g "$group" -n "VM is low on memory" --scopes "$vm_id" --severity 2 \
  --condition "avg Available Memory Bytes < 524288000" --window-size 15m --evaluation-frequency 5m --action ag-mts-portal

# Azure has no spending cap outside a trial, so this only warns: when the forecast
# passes the limit, and when actual spending passes 80% of it.
az rest --method put --only-show-errors --output none \
  --url "https://management.azure.com/subscriptions/$subscription/resourceGroups/$group/providers/Microsoft.Consumption/budgets/mts-portal?api-version=2023-05-01" \
  --body "$(jq -n --argjson amount "$budget" --arg mail "$alert" --arg start "$(date -u +%Y-%m-01T00:00:00Z)" '
    {properties: {category: "Cost", amount: $amount, timeGrain: "Monthly", timePeriod: {startDate: $start},
      notifications: {
        forecast: {enabled: true, operator: "GreaterThan", threshold: 100, thresholdType: "Forecasted", contactEmails: [$mail]},
        actual: {enabled: true, operator: "GreaterThan", threshold: 80, thresholdType: "Actual", contactEmails: [$mail]}}}}')" ||
  echo "The spending alert could not be created. Add it under Cost Management > Budgets." >&2

for id in "$storage_id" "$vault_id" "$(az network public-ip show -g "$group" -n pip-mts-portal --query id -o tsv)"; do
  az lock create --name keep --lock-type CanNotDelete --resource "$id" --only-show-errors --output none
done

echo
echo "Address   $(az network public-ip show -g "$group" -n pip-mts-portal --query ipAddress -o tsv)"
echo "Vault     $vault"
echo "Storage   $storage"
echo "Next: deploy/README.md, step 2."
