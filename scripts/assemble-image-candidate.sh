#!/usr/bin/env bash
# Tag one image's candidate from the digests its platform legs pushed.
#
# Each requested platform builds on its own native runner and pushes by digest
# only. This publishes the run's candidate tag over those digests and writes
# the resulting digest, which the image smokes, promotion and Flux address. A
# single leg is copied unchanged, so an amd64-only main push keeps the exact
# digest its build produced.
set -euo pipefail

: "${IMAGE:?IMAGE must name the image repository}"
: "${CANDIDATE_TAG:?CANDIDATE_TAG is required}"
: "${PLATFORMS:?PLATFORMS must list the requested platform legs}"
: "${DIGESTS:?DIGESTS must map each leg arch to the digest it pushed}"

# Fail closed before tagging anything: every requested leg reported a digest
# and nothing else did. A lost arm64 leg must never leave an amd64-only image
# under a multi-platform request.
sources=$(jq -nr \
  --argjson platforms "$PLATFORMS" \
  --argjson digests "$DIGESTS" \
  --arg image "$IMAGE" '
  ($platforms | map(.arch)) as $arches
  | if ($arches | length) == 0 then error("no platform legs were requested")
    elif ($digests | keys) != ($arches | sort) then
      error("leg digests for \($digests | keys) do not match the requested \($arches | sort)")
    else $arches[] | "\($image)@\($digests[.])"
    end')

refs=()
while IFS= read -r ref; do
  refs+=("$ref")
done <<<"$sources"

candidate="${IMAGE}:${CANDIDATE_TAG}"
# A single source is copied, including its attestation index; several are
# combined into one multi-platform index. Same flag as promote-images.sh, so a
# lone manifest is never wrapped in a new index with a different digest.
docker buildx imagetools create --prefer-index=false --tag "$candidate" "${refs[@]}"

manifest=$(docker buildx imagetools inspect --format '{{json .Manifest}}' "$candidate")
# Read back what the registry now serves, and keep it in the job log: the
# candidate must resolve every requested platform, or a host of that platform
# could not pull it.
jq . <<<"$manifest"
if ! jq -e --argjson platforms "$PLATFORMS" '
  [.manifests[]?.platform | "\(.os)/\(.architecture)"] as $served
  | all($platforms[].platform; . as $wanted | $served | any(. == $wanted))
  ' <<<"$manifest" >/dev/null; then
  echo "ERROR: ${candidate} does not serve every requested platform" >&2
  exit 1
fi

digest=$(jq -r '.digest' <<<"$manifest")
echo "candidate ${candidate} is ${digest}"
echo "digest=${digest}" >> "${GITHUB_OUTPUT:-/dev/null}"
