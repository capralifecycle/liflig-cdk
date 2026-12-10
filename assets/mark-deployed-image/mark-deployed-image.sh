#!/usr/bin/env bash
# Tags an image in an ECR repository with <prefix><tag> to mark it as deployed,
# so that the repository's lifecycle rule for that prefix keeps it.
#
# Fails if the image does not exist, if <prefix><tag> already marks another
# image, or if the lifecycle rule would not keep the image because at least
# <keep> images with the prefix were pushed after it.
#
# Usage: mark-deployed-image.sh <registry-id> <region> <repository> <tag> <prefix> <keep>
set -euo pipefail

registry_id=$1
region=$2
repository=$3
tag=$4
prefix=$5
keep=$6
mark="$prefix$tag"

ecr() {
  aws ecr "$1" --region "$region" --registry-id "$registry_id" \
    --repository-name "$repository" "${@:2}"
}

image_by_tag() {
  ecr batch-get-image --image-ids "imageTag=$1" --output json \
    --accepted-media-types \
    application/vnd.oci.image.index.v1+json \
    application/vnd.oci.image.manifest.v1+json \
    application/vnd.docker.distribution.manifest.list.v2+json \
    application/vnd.docker.distribution.manifest.v2+json
}

digest_of() {
  jq -r '.images[0].imageId.imageDigest // empty'
}

marked_digest() {
  image_by_tag "$mark" | digest_of
}

image=$(image_by_tag "$tag")
digest=$(digest_of <<<"$image")
if [ -z "$digest" ]; then
  echo "$repository:$tag does not exist" >&2
  exit 1
fi

marked=$(marked_digest)
if [ -z "$marked" ]; then
  # The manifest is written to a file so that its bytes, and therefore its
  # digest, stay exactly as stored.
  manifest_file=$(mktemp)
  jq -j '.images[0].imageManifest' <<<"$image" >"$manifest_file"
  media_type=$(jq -r '.images[0].imageManifestMediaType' <<<"$image")
  if ecr put-image --image-tag "$mark" --image-digest "$digest" \
    --image-manifest "file://$manifest_file" \
    --image-manifest-media-type "$media_type" >/dev/null; then
    marked=$digest
  else
    marked=$(marked_digest)
  fi
  rm -f "$manifest_file"
fi

if [ -z "$marked" ]; then
  echo "Could not tag $repository:$tag with $mark" >&2
  exit 1
fi
if [ "$marked" != "$digest" ]; then
  echo "$repository:$mark marks $marked, not $repository:$tag ($digest)" >&2
  exit 1
fi

# The image counts as marked even if the listing does not show the new tag yet.
rank=$(
  ecr describe-images --filter tagStatus=TAGGED --output json |
    jq --arg prefix "$prefix" --arg digest "$digest" '
      [.imageDetails[]
        | select(.imageDigest == $digest or any(.imageTags[]; startswith($prefix)))]
      | sort_by(.imagePushedAt) | reverse | map(.imageDigest) | index($digest)'
)
if [ "$rank" = null ] || [ "$rank" -ge "$keep" ]; then
  echo "$repository:$tag is not among the $keep most recently pushed images tagged $prefix*, so the lifecycle rules would expire it while it runs. Deploy a more recently pushed image instead, for example by building this version again in CI." >&2
  exit 1
fi

echo "Marked $repository:$tag ($digest) with $mark"
