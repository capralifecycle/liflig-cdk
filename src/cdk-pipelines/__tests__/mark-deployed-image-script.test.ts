import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { describe, it } from "node:test"
import { MARK_DEPLOYED_IMAGE_SCRIPT } from "../mark-deployed-images"

interface FakeImage {
  manifest: string
  tags: string[]
  pushedAt: string
}

interface FakeRegistry {
  images: FakeImage[]
  rejectPutImage?: boolean
  calls?: string[]
}

// Stands in for the AWS CLI by serving the ECR calls of the script from a JSON
// file. Like ECR, put-image rejects a manifest whose digest differs from
// --image-digest and a tag that already exists.
const FAKE_AWS = `#!/usr/bin/env node
const fs = require("node:fs")
const crypto = require("node:crypto")
const file = process.env.FAKE_REGISTRY
const registry = JSON.parse(fs.readFileSync(file, "utf-8"))
const [, , service, operation, ...rest] = process.argv
const args = {}
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith("--")) continue
  const name = rest[i].slice(2)
  const values = []
  while (rest[i + 1] !== undefined && !rest[i + 1].startsWith("--")) values.push(rest[++i])
  args[name] = values
}
const digestOf = (manifest) =>
  "sha256:" + crypto.createHash("sha256").update(manifest).digest("hex")
const byTag = (tag) => registry.images.find((image) => image.tags.includes(tag))
const save = () => fs.writeFileSync(file, JSON.stringify(registry))
registry.calls = [...(registry.calls ?? []), operation]
save()
const fail = (message) => {
  process.stderr.write(message + "\\n")
  process.exit(254)
}
if (service !== "ecr") fail("unexpected service " + service)
switch (operation) {
  case "batch-get-image": {
    const tag = args["image-ids"][0].replace(/^imageTag=/, "")
    const image = byTag(tag)
    process.stdout.write(JSON.stringify(image
      ? { images: [{ imageId: { imageDigest: digestOf(image.manifest), imageTag: tag }, imageManifest: image.manifest, imageManifestMediaType: "application/vnd.oci.image.manifest.v1+json" }], failures: [] }
      : { images: [], failures: [{ failureCode: "ImageNotFound" }] }))
    break
  }
  case "put-image": {
    if (registry.rejectPutImage) fail("AccessDeniedException")
    const manifest = fs.readFileSync(args["image-manifest"][0].replace(/^file:\\/\\//, ""), "utf-8")
    if (digestOf(manifest) !== args["image-digest"][0]) fail("ImageDigestDoesNotMatchException")
    const tag = args["image-tag"][0]
    if (byTag(tag)) fail("ImageTagAlreadyExistsException")
    const image = registry.images.find((candidate) => candidate.manifest === manifest)
    if (!image) fail("LayersNotFoundException")
    image.tags.push(tag)
    save()
    process.stdout.write("{}")
    break
  }
  case "describe-images":
    process.stdout.write(JSON.stringify({
      imageDetails: registry.images
        .filter((image) => image.tags.length > 0)
        .map((image) => ({ imageDigest: digestOf(image.manifest), imageTags: image.tags, imagePushedAt: image.pushedAt })),
    }))
    break
  default:
    fail("unexpected operation " + operation)
}
`

const manifest = (name: string): string =>
  JSON.stringify({ schemaVersion: 2, config: { digest: name } })

const digestOf = (content: string): string =>
  `sha256:${createHash("sha256").update(content).digest("hex")}`

const pushedAt = (minute: number): string =>
  `2026-12-01T10:${String(minute).padStart(2, "0")}:00+00:00`

const markImage = (registry: FakeRegistry, tag = "build-1") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mark-deployed-image-"))
  try {
    fs.writeFileSync(path.join(dir, "aws"), FAKE_AWS, { mode: 0o755 })
    const registryFile = path.join(dir, "registry.json")
    fs.writeFileSync(registryFile, JSON.stringify(registry))
    const result = spawnSync(
      "bash",
      [
        MARK_DEPLOYED_IMAGE_SCRIPT,
        "111111111111",
        "eu-west-1",
        "services/my-service",
        tag,
        "prod-",
        "10",
      ],
      {
        encoding: "utf-8",
        env: {
          ...process.env,
          PATH: `${dir}${path.delimiter}${process.env.PATH}`,
          FAKE_REGISTRY: registryFile,
        },
      },
    )
    const after: FakeRegistry = JSON.parse(
      fs.readFileSync(registryFile, "utf-8"),
    )
    return {
      status: result.status,
      stderr: result.stderr,
      tagsOf: (name: string) =>
        after.images.find((image) => image.manifest === manifest(name))?.tags,
      calls: after.calls ?? [],
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const deployed = (): FakeImage => ({
  manifest: manifest("deployed"),
  tags: ["build-1"],
  pushedAt: pushedAt(0),
})

const newerImages = (count: number, prefix: string): FakeImage[] =>
  Array.from({ length: count }, (_, index) => ({
    manifest: manifest(`newer-${index}`),
    tags: [`build-newer-${index}`, `${prefix}build-newer-${index}`],
    pushedAt: pushedAt(index + 1),
  }))

describe("mark-deployed-image.sh", () => {
  it("should tag the deployed image with the prefix followed by its tag", () => {
    const result = markImage({ images: [deployed()] })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.tagsOf("deployed"), ["build-1", "prod-build-1"])
  })

  it("should keep the digest of a manifest that ends with a newline", () => {
    const image = { ...deployed(), manifest: `${manifest("deployed")}\n` }
    const result = markImage({ images: [image] })
    assert.equal(result.status, 0, result.stderr)
  })

  it("should succeed without tagging again when the image is already marked", () => {
    const image = { ...deployed(), tags: ["build-1", "prod-build-1"] }
    const result = markImage({ images: [image] })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(!result.calls.includes("put-image"))
  })

  it("should fail when the mark already points at another image", () => {
    const other: FakeImage = {
      manifest: manifest("other"),
      tags: ["prod-build-1"],
      pushedAt: pushedAt(1),
    }
    const result = markImage({ images: [deployed(), other] })
    assert.notEqual(result.status, 0)
    assert.match(
      result.stderr,
      new RegExp(`prod-build-1 marks ${digestOf(manifest("other"))}`),
    )
  })

  it("should fail when the image does not exist", () => {
    const result = markImage({ images: [deployed()] }, "build-2")
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /services\/my-service:build-2 does not exist/)
    assert.ok(!result.calls.includes("put-image"))
  })

  it("should fail when ECR rejects the tag and nothing marks the image", () => {
    const result = markImage({ images: [deployed()], rejectPutImage: true })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Could not tag services\/my-service:build-1/)
  })

  it("should accept an image with 9 more recently pushed images marked for the environment", () => {
    const result = markImage({
      images: [deployed(), ...newerImages(9, "prod-")],
    })
    assert.equal(result.status, 0, result.stderr)
  })

  it("should fail when 10 more recently pushed images are marked for the environment", () => {
    const result = markImage({
      images: [deployed(), ...newerImages(10, "prod-")],
    })
    assert.notEqual(result.status, 0)
    assert.match(
      result.stderr,
      /not among the 10 most recently pushed images tagged prod-\*/,
    )
  })

  it("should ignore images marked for another environment", () => {
    const result = markImage({
      images: [deployed(), ...newerImages(10, "staging-")],
    })
    assert.equal(result.status, 0, result.stderr)
  })
})
