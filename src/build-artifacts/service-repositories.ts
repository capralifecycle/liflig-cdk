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
  /**
   * How many of the most recently pushed tagged images to keep. ECR counts
   * `nd-` images among them but never expires them through this rule, so
   * they take places that would otherwise keep default-branch images. Older
   * tagged images expire, even while an environment still runs one, and ECS
   * can then no longer start tasks from it.
   *
   * Set it above the number of tagged images, `nd-` images included, that CI
   * can push between two deploys of the environment that is deployed least
   * often. Must be a positive whole number.
   *
   * @default 500
   */
  maxTaggedImages?: number
}

const DEFAULT_MAX_TAGGED_IMAGES = 500
const NON_DEFAULT_BRANCH_IMAGES = 10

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

const validateMaxTaggedImages = ({
  name,
  maxTaggedImages,
}: ServiceRepositoryProps): string[] => {
  if (maxTaggedImages === undefined) {
    return []
  }
  if (cdk.Token.isUnresolved(maxTaggedImages)) {
    return [
      `maxTaggedImages of service repository ${name} must be a literal number, not a token`,
    ]
  }
  if (!Number.isSafeInteger(maxTaggedImages) || maxTaggedImages < 1) {
    return [
      `maxTaggedImages of service repository ${name} must be a positive whole number, but is ${maxTaggedImages}`,
    ]
  }
  return []
}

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
    ...validateMaxTaggedImages(repository),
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
 * The lifecycle rules of a service repository.
 *
 * ECR never expires an image that a higher-priority rule selected, but a
 * count rule still counts it. The `maxTaggedImages` tagged images therefore
 * include `nd-` images, which rule 3 never expires. Children of an image
 * index are untagged, and ECR does not expire them while the index exists.
 */
export const serviceRepositoryLifecycleRules = (
  maxTaggedImages = DEFAULT_MAX_TAGGED_IMAGES,
): ecr.LifecycleRule[] => [
  {
    rulePriority: 1,
    description: "Expire untagged images after 10 days",
    tagStatus: ecr.TagStatus.UNTAGGED,
    maxImageAge: cdk.Duration.days(10),
  },
  {
    rulePriority: 2,
    description: `Keep the ${NON_DEFAULT_BRANCH_IMAGES} most recent images built from a non-default branch`,
    tagStatus: ecr.TagStatus.TAGGED,
    tagPrefixList: ["nd-"],
    maxImageCount: NON_DEFAULT_BRANCH_IMAGES,
  },
  {
    rulePriority: 3,
    description: `Keep the ${maxTaggedImages} most recent tagged images`,
    tagStatus: ecr.TagStatus.TAGGED,
    tagPatternList: ["*"],
    maxImageCount: maxTaggedImages,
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
