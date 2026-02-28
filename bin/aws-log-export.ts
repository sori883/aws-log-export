#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { AwsLogExportStack } from '../lib/aws-log-export-stack';

const app = new cdk.App();
new AwsLogExportStack(app, 'AwsLogExportStack');

