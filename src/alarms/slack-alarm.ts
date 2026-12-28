import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { ArnFormat, Duration, Stack } from "aws-cdk-lib"
import * as cloudwatchActions from "aws-cdk-lib/aws-cloudwatch-actions"
import * as iam from "aws-cdk-lib/aws-iam"
import { Effect, PolicyStatement } from "aws-cdk-lib/aws-iam"
import * as lambda from "aws-cdk-lib/aws-lambda"
import type * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import * as sns from "aws-cdk-lib/aws-sns"
import * as constructs from "constructs"

const __file = fileURLToPath(import.meta.url)
const __dir = path.dirname(__file)

export interface SlackAlarmProps {
  projectName: string
  envName: string
  /**
   * A plaintext secret containing the URL of a Slack incoming webhook.
   * The webhook should be created through a Slack app, and only allows posting to one specific Slack channel.
   * See Slack's official documentation (e.g., https://api.slack.com/messaging/webhooks) for more details.
   *
   * NOTE: Incoming webhooks created through legacy custom integrations in Slack are not supported.
   */
  slackWebhookUrlSecret: secretsmanager.ISecret
  allowLogHandlerInvokeFromAllLogGroups?: boolean
}

/**
 * Creates
 * - SNS Topic that can be used to action alarms, with a Lambda
 * that will send a message to Slack for the alarm.
 * - A reusable Lambda that accepts CloudWatch Logs subscription events and posts
 * formatted error messages to Slack.
 */
export class SlackAlarm extends constructs.Construct {
  public readonly alarmTopic: sns.Topic
  public readonly snsAction: cloudwatchActions.SnsAction
  public readonly logHandler: lambda.Function

  constructor(scope: constructs.Construct, id: string, props: SlackAlarmProps) {
    super(scope, id)

    this.alarmTopic = new sns.Topic(this, "Topic")

    this.snsAction = new cloudwatchActions.SnsAction(this.alarmTopic)

    const slackLambda = new lambda.Function(this, "Function", {
      code: lambda.Code.fromAsset(
        path.join(__dir, "../../assets/slack-alarm-lambda"),
      ),
      description:
        "Receives CloudWatch Alarms through SNS and sends a formatted version to Slack",
      handler: "index.handler",
      memorySize: 128,
      runtime: lambda.Runtime.PYTHON_3_13,
      timeout: Duration.seconds(6),
      environment: {
        SLACK_URL_SECRET_NAME: props.slackWebhookUrlSecret.secretName,
        PROJECT_NAME: props.projectName,
        ENVIRONMENT_NAME: props.envName,
      },
    })

    this.logHandler = new lambda.Function(this, "LogHandler", {
      code: lambda.Code.fromAsset(
        path.join(__dir, "../../assets", "slack-error-log-handler-lambda"),
      ),
      description:
        "Receives CloudWatch Logs subscription events and sends formatted errors to Slack",
      handler: "index.handler",
      memorySize: 128,
      runtime: lambda.Runtime.PYTHON_3_14,
      timeout: Duration.seconds(10),
      environment: {
        SLACK_URL_SECRET_NAME: props.slackWebhookUrlSecret.secretName,
        PROJECT_NAME: props.projectName,
        ENVIRONMENT_NAME: props.envName,
      },
    })

    props.slackWebhookUrlSecret.grantRead(this.logHandler)
    props.slackWebhookUrlSecret.grantRead(slackLambda)

    // https://github.com/capralifecycle/liflig-cdk/pull/479
    if (props.allowLogHandlerInvokeFromAllLogGroups ?? false) {
      this.logHandler.addPermission("AllowInvokeFromCloudWatchLogs", {
        principal: new iam.ServicePrincipal("logs.amazonaws.com"),
        sourceAccount: Stack.of(this).account,
        sourceArn: Stack.of(this).formatArn({
          service: "logs",
          resource: "log-group",
          resourceName: "*",
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
      })
    }

    slackLambda.addPermission("InvokePermission", {
      action: "lambda:InvokeFunction",
      principal: new iam.ServicePrincipal("sns.amazonaws.com"),
      sourceArn: this.alarmTopic.topicArn,
    })
    slackLambda.addToRolePolicy(
      new PolicyStatement({
        actions: ["cloudwatch:DescribeAlarms"],
        effect: Effect.ALLOW,
        resources: ["*"],
      }),
    )

    new sns.Subscription(this, "Subscription", {
      endpoint: slackLambda.functionArn,
      protocol: sns.SubscriptionProtocol.LAMBDA,
      topic: this.alarmTopic,
    })
  }
}
