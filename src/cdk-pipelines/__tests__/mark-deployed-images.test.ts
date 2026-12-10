import assert from "node:assert/strict"
import { describe, it } from "node:test"
import * as cdk from "aws-cdk-lib"
import { Match, Template } from "aws-cdk-lib/assertions"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as s3 from "aws-cdk-lib/aws-s3"
import type * as constructs from "constructs"
import { BuildArtifacts } from "../../build-artifacts"
import { LifligCdkPipeline } from "../liflig-cdk-pipeline"

const BUILD_ACCOUNT = "111111111111"
const TARGET_ACCOUNT = "222222222222"
const REGION = "eu-west-1"

type ImageFactory = (scope: constructs.Construct) => ecs.ContainerImage

const serviceImage =
  (name: string, tag: string, account = BUILD_ACCOUNT): ImageFactory =>
  (scope) =>
    BuildArtifacts.serviceImage(scope, "Image", { account, name, tag })

const serviceStack = (
  stage: cdk.Stage,
  id: string,
  image: ImageFactory,
): cdk.Stack => {
  const stack = new cdk.Stack(stage, id)
  new ecs.FargateTaskDefinition(stack, "TaskDefinition").addContainer(
    "Container",
    { image: image(stack) },
  )
  return stack
}

const pipelineStack = (region = REGION) => {
  const app = new cdk.App()
  const stack = new cdk.Stack(app, "Pipeline", {
    env: { account: BUILD_ACCOUNT, region },
  })
  const pipeline = new LifligCdkPipeline(stack, "Pipeline", {
    artifactsBucket: new s3.Bucket(stack, "Bucket"),
    pipelineName: "my-pipeline",
    sourceType: "cdk-source",
  })
  const stage = (id: string, images: ImageFactory[]) => {
    const created = new cdk.Stage(stack, id, {
      env: { account: TARGET_ACCOUNT, region: REGION },
    })
    images.forEach((image, index) => {
      serviceStack(created, `Service${index}`, image)
    })
    return created
  }
  return { stack, pipeline, stage }
}

const markCommands = (template: Template): string[] =>
  Object.values(template.findResources("AWS::CodeBuild::Project"))
    .map((project) => JSON.parse(project.Properties.Source.BuildSpec))
    .flatMap((buildSpec) => buildSpec.phases?.build?.commands ?? [])
    .filter((command: string) =>
      command.startsWith("bash mark-deployed-image.sh"),
    )

describe("LifligCdkPipeline.markDeployedImages", () => {
  it("should tag each image after the stage has deployed it", () => {
    const { stack, pipeline, stage } = pipelineStack()
    const prod = stage("Prod", [serviceImage("my-service", "build-1")])
    pipeline.cdkPipeline.addStage(prod, {
      post: [pipeline.markDeployedImages(prod, "prod")],
    })
    const template = Template.fromStack(stack)

    assert.deepEqual(markCommands(template), [
      `bash mark-deployed-image.sh ${BUILD_ACCOUNT} ${REGION} services/my-service build-1 prod- 10`,
    ])
    const actions = Object.values(
      template.findResources("AWS::CodePipeline::Pipeline"),
    )[0]
      .Properties.Stages.find((s: { Name: string }) => s.Name === "Prod")
      .Actions.map((a: { Name: string; RunOrder: number }) => [
        a.Name,
        a.RunOrder,
      ])
    const runOrder = Object.fromEntries(actions)
    assert.ok(
      runOrder.MarkDeployedImages > runOrder["Service0.Deploy"],
      JSON.stringify(actions),
    )
  })

  it("should let the step read and tag only the repositories of the deployed images", () => {
    const { stack, pipeline, stage } = pipelineStack()
    const prod = stage("Prod", [
      serviceImage("my-service", "build-1"),
      serviceImage("other-service", "build-2"),
    ])
    pipeline.cdkPipeline.addStage(prod, {
      post: [pipeline.markDeployedImages(prod, "prod")],
    })
    Template.fromStack(stack).hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Effect: "Allow",
            Action: ["ecr:BatchGetImage", "ecr:DescribeImages", "ecr:PutImage"],
            Resource: [
              `arn:aws:ecr:${REGION}:${BUILD_ACCOUNT}:repository/services/my-service`,
              `arn:aws:ecr:${REGION}:${BUILD_ACCOUNT}:repository/services/other-service`,
            ].map((arn) => ({
              "Fn::Join": [
                "",
                [
                  "arn:",
                  { Ref: "AWS::Partition" },
                  arn.slice("arn:aws".length),
                ],
              ],
            })),
          },
        ]),
      },
    })
  })

  it("should tag an image once when several stacks of the stage use it", () => {
    const { stack, pipeline, stage } = pipelineStack()
    const prod = stage("Prod", [
      serviceImage("my-service", "build-1"),
      serviceImage("my-service", "build-1"),
    ])
    pipeline.cdkPipeline.addStage(prod, {
      post: [pipeline.markDeployedImages(prod, "prod")],
    })
    assert.equal(markCommands(Template.fromStack(stack)).length, 1)
  })

  it("should mark the images of each stage for its own environment", () => {
    const { stack, pipeline, stage } = pipelineStack()
    const staging = stage("Staging", [serviceImage("my-service", "build-1")])
    const prod = stage("Prod", [serviceImage("my-service", "build-1")])
    pipeline.cdkPipeline.addStage(staging, {
      post: [pipeline.markDeployedImages(staging, "staging")],
    })
    pipeline.cdkPipeline.addStage(prod, {
      post: [pipeline.markDeployedImages(prod, "prod")],
    })
    assert.deepEqual(markCommands(Template.fromStack(stack)).sort(), [
      `bash mark-deployed-image.sh ${BUILD_ACCOUNT} ${REGION} services/my-service build-1 prod- 10`,
      `bash mark-deployed-image.sh ${BUILD_ACCOUNT} ${REGION} services/my-service build-1 staging- 10`,
    ])
  })

  it("should throw when the stage imports a service repository without serviceImage", () => {
    const { pipeline, stage } = pipelineStack()
    const prod = stage("Prod", [
      (scope) =>
        ecs.ContainerImage.fromEcrRepository(
          BuildArtifacts.importServiceRepository(scope, "Repository", {
            account: BUILD_ACCOUNT,
            name: "my-service",
          }),
          "build-1",
        ),
    ])
    assert.throws(
      () => pipeline.markDeployedImages(prod, "prod"),
      /services\/my-service at .* is imported without BuildArtifacts\.serviceImage/,
    )
  })

  it("should throw when the stage deploys no image from a service repository", () => {
    const { pipeline, stage } = pipelineStack()
    const prod = stage("Prod", [
      () => ecs.ContainerImage.fromRegistry("public.ecr.aws/nginx/nginx"),
    ])
    assert.throws(
      () => pipeline.markDeployedImages(prod, "prod"),
      /Stage Prod deploys no image created with BuildArtifacts\.serviceImage/,
    )
  })

  it("should throw when the tag is only known at deploy time", () => {
    const { pipeline, stage } = pipelineStack()
    const prod = stage("Prod", [
      (scope) =>
        serviceImage(
          "my-service",
          new cdk.CfnParameter(scope, "Tag").valueAsString,
        )(scope),
    ])
    assert.throws(
      () => pipeline.markDeployedImages(prod, "prod"),
      /The tag of services\/my-service at .* must be known at synth/,
    )
  })

  it("should throw when the tag is not a valid image tag", () => {
    const { pipeline, stage } = pipelineStack()
    const prod = stage("Prod", [serviceImage("my-service", "build 1; rm")])
    assert.throws(
      () => pipeline.markDeployedImages(prod, "prod"),
      /Tag build 1; rm of services\/my-service at .* is not a valid tag/,
    )
  })

  it("should throw when the repository is in another account than the pipeline", () => {
    const { pipeline, stage } = pipelineStack()
    const prod = stage("Prod", [
      serviceImage("my-service", "build-1", "333333333333"),
    ])
    assert.throws(
      () => pipeline.markDeployedImages(prod, "prod"),
      /services\/my-service is in account 333333333333, but the pipeline runs in account 111111111111/,
    )
  })

  it("should throw when the repository is in another region than the pipeline", () => {
    const { pipeline, stage } = pipelineStack("eu-north-1")
    const prod = stage("Prod", [serviceImage("my-service", "build-1")])
    assert.throws(
      () => pipeline.markDeployedImages(prod, "prod"),
      /services\/my-service is in region eu-west-1, but the pipeline runs in region eu-north-1/,
    )
  })
})
