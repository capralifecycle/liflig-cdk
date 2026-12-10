import { Construct } from "constructs"
import { CfnOutput, Stack, StackProps, Stage, StageProps } from "aws-cdk-lib"
import { LifligCdkPipeline } from "../src/cdk-pipelines"
import { BuildArtifacts } from "../src/build-artifacts"
import { FargateTaskDefinition } from "aws-cdk-lib/aws-ecs"
import { Bucket } from "aws-cdk-lib/aws-s3"

class ExampleStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props)

    new CfnOutput(this, "ExampleOutput", {
      value: "hello world",
    })
  }
}

class ExampleStage extends Stage {
  constructor(scope: Construct, id: string, props?: StageProps) {
    super(scope, id, props)

    new ExampleStack(this, "example")
  }
}

class ExampleServiceStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props)

    new FargateTaskDefinition(this, "TaskDefinition").addContainer(
      "Container",
      {
        image: BuildArtifacts.serviceImage(this, "Image", {
          account: "112233445566",
          region: "eu-west-1",
          name: "example-service",
          tag: "20260101-120000z-1234567890-abcd1234-main",
        }),
      },
    )
  }
}

class ExampleServiceStage extends Stage {
  constructor(scope: Construct, id: string, props?: StageProps) {
    super(scope, id, props)

    new ExampleServiceStack(this, "service")
  }
}

export class LifligCdkPipelineCdkSourceStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props)

    const artifactsBucket = new Bucket(this, "ArtifactsBucket")
    const pipeline = new LifligCdkPipeline(this, "Pipeline", {
      artifactsBucket: artifactsBucket,
      pipelineName: "test-pipeline",
      sourceType: "cdk-source",
    })

    pipeline.cdkPipeline.addStage(new ExampleStage(this, "example"))

    const serviceStage = new ExampleServiceStage(this, "service")
    pipeline.cdkPipeline.addStage(serviceStage, {
      post: [pipeline.markDeployedImages(serviceStage, "prod")],
    })
  }
}

export class LifligCdkPipelineCloudAssemblyStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props)

    const artifactsBucket = new Bucket(this, "ArtifactsBucket")
    const pipeline = new LifligCdkPipeline(this, "Pipeline", {
      artifactsBucket: artifactsBucket,
      pipelineName: "test-pipeline",
      sourceType: "cloud-assembly",
    })

    pipeline.cdkPipeline.addStage(new ExampleStage(this, "example"))
  }
}
