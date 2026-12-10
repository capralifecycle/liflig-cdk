import * as cdk from "aws-cdk-lib"
import * as ecr from "aws-cdk-lib/aws-ecr"
import * as iam from "aws-cdk-lib/aws-iam"
import type * as constructs from "constructs"

export interface ServiceRepositoryProps {
  /**
   * The name of the GitHub repository that builds the image.
   *
   * The ECR repository is named `services/<name>`. ECR only accepts
   * lowercase letters and digits, separated by a single `.`, `_` or `-`.
   *
   * @example "my-service"
   */
  name: string
  /**
   * The owner of the GitHub repository.
   *
   * @default "capralifecycle"
   */
  owner?: string
}

const SERVICE_REPOSITORY_PREFIX = "services/"
const MAX_REPOSITORY_NAME_LENGTH = 256
const NAME_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/
const OWNER_PATTERN = /^[a-zA-Z0-9-]+$/
const MAX_MUTABLE_TAGS = 5
const MUTABLE_TAG_PATTERN = /^[0-9a-zA-Z._*-]{1,128}$/
const MATCH_ALL_PATTERN = /^\*+$/

const PULL_ACTIONS = [
  "ecr:BatchCheckLayerAvailability",
  "ecr:GetDownloadUrlForLayer",
  "ecr:BatchGetImage",
]
const PUSH_ACTIONS = [
  "ecr:CompleteLayerUpload",
  "ecr:UploadLayerPart",
  "ecr:InitiateLayerUpload",
  "ecr:PutImage",
]

export const serviceRepositoryName = (name: string): string =>
  `${SERVICE_REPOSITORY_PREFIX}${name}`

/**
 * The ARN that matches every service repository in the account of `scope`.
 */
export const serviceRepositoriesArn = (scope: constructs.Construct): string =>
  cdk.Arn.format(
    {
      service: "ecr",
      resource: "repository",
      resourceName: `${SERVICE_REPOSITORY_PREFIX}*`,
    },
    cdk.Stack.of(scope),
  )

export const validateServiceRepositoryName = (name: string): string[] => [
  ...(NAME_PATTERN.test(name)
    ? []
    : [
        `Service repository name ${name} must be lowercase letters and digits, separated by a single '.', '_' or '-'`,
      ]),
  ...(serviceRepositoryName(name).length <= MAX_REPOSITORY_NAME_LENGTH
    ? []
    : [
        `Service repository name ${name} must be at most ${MAX_REPOSITORY_NAME_LENGTH - SERVICE_REPOSITORY_PREFIX.length} characters`,
      ]),
]

/**
 * Returns a list of validation error messages. An empty list means the
 * repositories are valid.
 */
export const validateServiceRepositories = (
  repositories: ServiceRepositoryProps[],
): string[] => {
  const errors = repositories.flatMap((repository) => [
    ...validateServiceRepositoryName(repository.name),
    ...(repository.owner === undefined || OWNER_PATTERN.test(repository.owner)
      ? []
      : [
          `Owner ${repository.owner} of service repository ${repository.name} contains invalid characters`,
        ]),
  ])
  const names = repositories.map((repository) => repository.name)
  const duplicates = new Set(
    names.filter((name, index) => names.indexOf(name) !== index),
  )
  for (const name of duplicates) {
    errors.push(`Service repository ${name} is listed more than once`)
  }
  return errors
}

/**
 * Returns a list of validation error messages. An empty list means the
 * patterns are valid.
 */
export const validateMutableTags = (patterns: string[]): string[] => {
  const resolved = patterns.filter(
    (pattern) => !cdk.Token.isUnresolved(pattern),
  )
  const errors = [
    ...(resolved.length < patterns.length
      ? ["Mutable tag patterns must be literal strings, not tokens"]
      : []),
    ...resolved
      .filter((pattern) => !MUTABLE_TAG_PATTERN.test(pattern))
      .map(
        (pattern) =>
          `Mutable tag pattern '${pattern}' must be 1 to 128 letters, digits, '.', '_', '-' or '*'`,
      ),
    ...resolved
      .filter((pattern) => MATCH_ALL_PATTERN.test(pattern))
      .map(
        (pattern) =>
          `Mutable tag pattern '${pattern}' matches every tag, which makes every tag mutable`,
      ),
  ]
  if (patterns.length > MAX_MUTABLE_TAGS) {
    errors.push(
      `At most ${MAX_MUTABLE_TAGS} mutable tag patterns are allowed, but ${patterns.length} were given`,
    )
  }
  const duplicates = new Set(
    patterns.filter((pattern, index) => patterns.indexOf(pattern) !== index),
  )
  for (const pattern of duplicates) {
    errors.push(`Mutable tag pattern '${pattern}' is listed more than once`)
  }
  return errors
}

/**
 * Makes every tag immutable except those matching `mutableTags`.
 */
export const serviceRepositoryTagMutability = (
  mutableTags: string[],
): Pick<
  ecr.RepositoryProps,
  "imageTagMutability" | "imageTagMutabilityExclusionFilters"
> =>
  mutableTags.length === 0
    ? { imageTagMutability: ecr.TagMutability.IMMUTABLE }
    : {
        imageTagMutability: ecr.TagMutability.IMMUTABLE_WITH_EXCLUSION,
        imageTagMutabilityExclusionFilters: mutableTags.map((pattern) =>
          ecr.ImageTagMutabilityExclusionFilter.wildcard(pattern),
        ),
      }

/**
 * The environments whose deployed images the service repositories keep.
 */
export const DEPLOYED_IMAGE_ENVIRONMENTS = ["prod", "staging"] as const

/**
 * An environment whose deployed images the service repositories keep.
 */
export type DeployedImageEnvironment =
  (typeof DEPLOYED_IMAGE_ENVIRONMENTS)[number]

/**
 * How many of the most recent images deployed to each environment the
 * service repositories keep.
 */
export const DEPLOYED_IMAGES_KEPT = 10

/**
 * The prefix of the tag that marks an image as deployed to `environment`.
 */
export const deployedImageTagPrefix = (
  environment: DeployedImageEnvironment,
): string => `${environment}-`

/**
 * The lifecycle rules of every service repository.
 *
 * ECR never expires an image that a higher-priority rule selected, but a
 * lower-priority count rule still counts it. The 100 tagged images therefore
 * include the deployed and `nd-` images that the rules before it keep.
 * Children of an image index are untagged, and ECR does not expire them while
 * the index exists.
 */
export const serviceRepositoryLifecycleRules = (): ecr.LifecycleRule[] => [
  ...DEPLOYED_IMAGE_ENVIRONMENTS.map(
    (environment, index): ecr.LifecycleRule => ({
      rulePriority: index + 1,
      description: `Keep the ${DEPLOYED_IMAGES_KEPT} most recent images deployed to ${environment}`,
      tagStatus: ecr.TagStatus.TAGGED,
      tagPrefixList: [deployedImageTagPrefix(environment)],
      maxImageCount: DEPLOYED_IMAGES_KEPT,
    }),
  ),
  {
    rulePriority: DEPLOYED_IMAGE_ENVIRONMENTS.length + 1,
    description: "Expire untagged images after 10 days",
    tagStatus: ecr.TagStatus.UNTAGGED,
    maxImageAge: cdk.Duration.days(10),
  },
  {
    rulePriority: DEPLOYED_IMAGE_ENVIRONMENTS.length + 2,
    description:
      "Keep the 10 most recent images built from a non-default branch",
    tagStatus: ecr.TagStatus.TAGGED,
    tagPrefixList: ["nd-"],
    maxImageCount: 10,
  },
  {
    rulePriority: DEPLOYED_IMAGE_ENVIRONMENTS.length + 3,
    description: "Keep the 100 most recent tagged images",
    tagStatus: ecr.TagStatus.TAGGED,
    tagPatternList: ["*"],
    maxImageCount: 100,
  },
]

/**
 * Grants pull and push on every service repository in the account.
 *
 * The authorization token is granted explicitly, since no repository
 * grant adds it when the stack has no shared repository.
 */
export const grantServiceRepositoriesPullPush = (
  scope: constructs.Construct,
  grantee: iam.IGrantable,
): void => {
  iam.Grant.addToPrincipal({
    grantee,
    actions: [...PULL_ACTIONS, ...PUSH_ACTIONS],
    resourceArns: [serviceRepositoriesArn(scope)],
  })
  iam.Grant.addToPrincipal({
    grantee,
    actions: ["ecr:GetAuthorizationToken"],
    resourceArns: ["*"],
  })
}
