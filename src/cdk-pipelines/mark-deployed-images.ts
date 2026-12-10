import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import * as cdk from "aws-cdk-lib"
import * as iam from "aws-cdk-lib/aws-iam"
import * as pipelines from "aws-cdk-lib/pipelines"
import {
  DEPLOYED_IMAGES_KEPT,
  type DeployedImageEnvironment,
  deployedImageTagPrefix,
} from "../build-artifacts/service-repositories"
import { ServiceRepositoryReference } from "../build-artifacts/service-repository-reference"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const MARK_DEPLOYED_IMAGE_SCRIPT = path.join(
  __dirname,
  "../../assets/mark-deployed-image/mark-deployed-image.sh",
)

const ACCOUNT_PATTERN = /^\d{12}$/
const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d$/
// The tag grammar of the OCI distribution spec.
const TAG_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/

export interface DeployedImage {
  account: string
  region: string
  repositoryName: string
  tag: string
}

const imageKey = (image: DeployedImage): string =>
  `${image.account}/${image.region}/${image.repositoryName}:${image.tag}`

const describe = (reference: ServiceRepositoryReference): string =>
  `${reference.repositoryName} at ${reference.node.path}`

const referenceErrors = (reference: ServiceRepositoryReference): string[] => {
  if (reference.tag === undefined) {
    return [
      `${describe(reference)} is imported without BuildArtifacts.serviceImage, so its image cannot be marked`,
    ]
  }
  const values = {
    account: reference.account,
    region: reference.region,
    tag: reference.tag,
  }
  const unresolved = Object.entries(values)
    .filter(([, value]) => cdk.Token.isUnresolved(value))
    .map(([name]) => name)
  if (unresolved.length > 0) {
    return [
      `The ${unresolved.join(", ")} of ${describe(reference)} must be known at synth`,
    ]
  }
  return [
    ...(ACCOUNT_PATTERN.test(values.account)
      ? []
      : [`Account ${values.account} of ${describe(reference)} is invalid`]),
    ...(REGION_PATTERN.test(values.region)
      ? []
      : [`Region ${values.region} of ${describe(reference)} is invalid`]),
    ...(TAG_PATTERN.test(values.tag)
      ? []
      : [`Tag ${values.tag} of ${describe(reference)} is not a valid tag`]),
  ]
}

/**
 * Finds the images that `stage` deploys from service repositories.
 *
 * Returns a list of validation error messages, which is empty when every
 * service repository in the stage is referenced through
 * `BuildArtifacts.serviceImage` with values known at synth.
 */
export const findDeployedImages = (
  stage: cdk.Stage,
): { images: DeployedImage[]; errors: string[] } => {
  const references = stage.node
    .findAll()
    .filter(
      (construct): construct is ServiceRepositoryReference =>
        construct instanceof ServiceRepositoryReference,
    )
  const errors = references.flatMap(referenceErrors)
  if (references.length === 0) {
    errors.push(
      `Stage ${stage.stageName} deploys no image created with BuildArtifacts.serviceImage`,
    )
  }
  if (errors.length > 0) {
    return { images: [], errors }
  }
  const images = references.map(
    (reference): DeployedImage => ({
      account: reference.account,
      region: reference.region,
      repositoryName: reference.repositoryName,
      tag: reference.tag ?? "",
    }),
  )
  const unique = new Map(images.map((image) => [imageKey(image), image]))
  return {
    images: [...unique.values()].sort((a, b) =>
      imageKey(a).localeCompare(imageKey(b)),
    ),
    errors: [],
  }
}

/**
 * Validates that the pipeline can tag the images, which it can only do in
 * repositories of its own account and region.
 */
export const validateDeployedImageLocations = (
  images: DeployedImage[],
  pipelineAccount: string,
  pipelineRegion: string,
): string[] =>
  images.flatMap((image) => [
    ...(cdk.Token.isUnresolved(pipelineAccount) ||
    image.account === pipelineAccount
      ? []
      : [
          `${image.repositoryName} is in account ${image.account}, but the pipeline runs in account ${pipelineAccount}`,
        ]),
    ...(cdk.Token.isUnresolved(pipelineRegion) ||
    image.region === pipelineRegion
      ? []
      : [
          `${image.repositoryName} is in region ${image.region}, but the pipeline runs in region ${pipelineRegion}`,
        ]),
  ])

/**
 * A CodeBuild step that tags each image in `images` with
 * `<environment>-<tag>`.
 */
export const markDeployedImagesStep = (
  scope: cdk.Stack,
  environment: DeployedImageEnvironment,
  images: DeployedImage[],
): pipelines.CodeBuildStep => {
  const script = fs.readFileSync(MARK_DEPLOYED_IMAGE_SCRIPT, "utf-8")
  const scriptFile = "mark-deployed-image.sh"
  return new pipelines.CodeBuildStep("MarkDeployedImages", {
    commands: [
      `cat > ${scriptFile} <<'MARK_DEPLOYED_IMAGE'\n${script}MARK_DEPLOYED_IMAGE`,
      ...images.map((image) =>
        [
          "bash",
          scriptFile,
          image.account,
          image.region,
          image.repositoryName,
          image.tag,
          deployedImageTagPrefix(environment),
          String(DEPLOYED_IMAGES_KEPT),
        ].join(" "),
      ),
    ],
    rolePolicyStatements: [
      new iam.PolicyStatement({
        actions: ["ecr:BatchGetImage", "ecr:DescribeImages", "ecr:PutImage"],
        resources: [
          ...new Set(
            images.map((image) =>
              cdk.Arn.format(
                {
                  service: "ecr",
                  resource: "repository",
                  resourceName: image.repositoryName,
                  account: image.account,
                  region: image.region,
                },
                scope,
              ),
            ),
          ),
        ],
      }),
    ],
  })
}
