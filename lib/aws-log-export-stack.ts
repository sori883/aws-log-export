import * as cdk from 'aws-cdk-lib/core';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import { Construct } from 'constructs';

export class AwsLogExportStack extends cdk.Stack {
  constructor(scope: Construct, id: string) {
    super(scope, id);

    const daysAgo = 180; // ログ出力期間
    const tagKey = 'log-export'; // ログ出力するタグのキー
    const tagValue = 'true'; // ログ出力するタグの値

    const s3Prefix = 'logs';
    const scheduleExpression = 'cron(0 1 * * ? *)';
    const executionTimeoutSeconds = 3600;
    const retentionPeriodDays = 7;


    // --------------------------------------------------
    // S3 Bucket - ログエクスポート先
    // --------------------------------------------------
    const logExportBucket = new s3.Bucket(this, 'LogExportBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [
        {
          id: 'ExpireOldLogs',
          enabled: true,
          expiration: cdk.Duration.days(90),
        },
      ],
    });

    // CloudWatch Logs が S3 バケットに書き込むためのポリシー
    logExportBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCWLogsExport',
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
        actions: ['s3:GetBucketAcl'],
        resources: [logExportBucket.bucketArn],
        conditions: {
          StringEquals: {
            'aws:SourceAccount': this.account,
          },
        },
      }),
    );

    logExportBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCWLogsPutObject',
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
        actions: ['s3:PutObject'],
        resources: [`${logExportBucket.bucketArn}/*`],
        conditions: {
          StringEquals: {
            's3:x-amz-acl': 'bucket-owner-full-control',
            'aws:SourceAccount': this.account,
          },
        },
      }),
    );

    // --------------------------------------------------
    // IAM Role - Lambda 実行ロール
    // --------------------------------------------------
    const lambdaExecutionRole = new iam.Role(this, 'LambdaExecutionRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicDurableExecutionRolePolicy'),
      ],
      inlinePolicies: {
        LogExportPolicy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ['logs:CreateExportTask', 'logs:DescribeExportTasks'],
              resources: ['*'],
            }),
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ['tag:GetResources'],
              resources: ['*'],
            }),
          ],
        }),
      },
    });

    // --------------------------------------------------
    // Lambda Durable Function
    // --------------------------------------------------
    const logExportFunction = new lambda.Function(this, 'LogExportFunction', {
      functionName: 'log-export',
      runtime: new lambda.Runtime('python3.14', lambda.RuntimeFamily.PYTHON),
      handler: 'handler.handler',
      code: lambda.Code.fromAsset('resource'),
      role: lambdaExecutionRole,
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      environment: {
        TAG_KEY: tagKey,
        TAG_VALUE: tagValue,
        S3_BUCKET_NAME: logExportBucket.bucketName,
      },
      durableConfig: {
        executionTimeout: cdk.Duration.seconds(executionTimeoutSeconds),
        retentionPeriod: cdk.Duration.days(retentionPeriodDays),
      },
    });

    // Durable Function は qualified ARN (バージョンまたはエイリアス) が必要
    const version = logExportFunction.currentVersion;
    const alias = new lambda.Alias(this, 'LogExportFunctionAlias', {
      aliasName: 'prod',
      version,
    });

    // --------------------------------------------------
    // IAM Role - EventBridge Scheduler 用
    // --------------------------------------------------
    const schedulerRole = new iam.Role(this, 'SchedulerExecutionRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
      inlinePolicies: {
        InvokeLambdaPolicy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: ['lambda:InvokeFunction'],
              resources: [alias.functionArn],
            }),
          ],
        }),
      },
    });

    // --------------------------------------------------
    // EventBridge Scheduler - 日次トリガー
    // --------------------------------------------------
    new scheduler.CfnSchedule(this, 'DailyExportSchedule', {
      name: 'log-export-daily',
      scheduleExpression: scheduleExpression,
      scheduleExpressionTimezone: 'UTC',
      flexibleTimeWindow: {
        mode: 'OFF',
      },
      target: {
        arn: alias.functionArn,
        roleArn: schedulerRole.roleArn,
        input: JSON.stringify({ days_ago: daysAgo }),
        retryPolicy: {
          maximumRetryAttempts: 2,
          maximumEventAgeInSeconds: 3600,
        },
      },
    });
  }
}
