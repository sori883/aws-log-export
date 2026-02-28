import os
from aws_durable_execution_sdk_python.config import Duration
from aws_durable_execution_sdk_python import durable_execution, DurableContext
import boto3

logs_client = boto3.client("logs")
tagging_client = boto3.client("resourcegroupstaggingapi")

# 環境変数
EXPORT_BUCKET = os.environ["S3_BUCKET_NAME"]
TARGET_TAG_KEY = os.environ.get("TAG_KEY", "export-logs")
TARGET_TAG_VALUE = os.environ.get("TAG_VALUE", "true")


@durable_execution
def handler(event: dict, context: DurableContext):
    import time
    from datetime import datetime

    now = int(time.time() * 1000)
    days_ago = event.get("days_ago", 90)
    from_time = now - days_ago * 24 * 60 * 60 * 1000
    to_time = now
    date_str = datetime.fromtimestamp(to_time / 1000).strftime("%Y-%m-%d")

    # Step 1: 特定タグが付与されたロググループを取得
    def get_target_log_groups(_):
        log_groups = []
        paginator = tagging_client.get_paginator("get_resources")

        for page in paginator.paginate(
            TagFilters=[{"Key": TARGET_TAG_KEY, "Values": [TARGET_TAG_VALUE]}],
            ResourceTypeFilters=["logs:log-group"],
        ):
            for resource in page.get("ResourceTagMappingList", []):
                arn = resource["ResourceARN"]
                log_group_name = arn.split(":log-group:")[-1]
                if log_group_name.endswith(":*"):
                    log_group_name = log_group_name[:-2]
                log_groups.append(log_group_name)

        return log_groups

    log_groups = context.step(get_target_log_groups, name="get-target-log-groups")

    if not log_groups:
        return {"status": "NO_TARGET", "message": "No log groups found with target tag"}

    # Step 2: エクスポートAPIは並行実行出来ないため個別に出力
    results = []

    for log_group_name in log_groups:
        # エクスポートタスク作成
        def create_export_task(_, lg=log_group_name):
            prefix = f"logs/{lg.replace('/', '-').lstrip('-')}/{date_str}"
            response = logs_client.create_export_task(
                logGroupName=lg,
                fromTime=from_time,
                to=to_time,
                destination=EXPORT_BUCKET,
                destinationPrefix=prefix,
            )
            return response["taskId"]

        task_id = context.step(create_export_task, name=f"create-export-{log_group_name}")

        # このタスクが完了するまで待つ（次のタスクを作成する前に）
        status = "PENDING"

        while status != "COMPLETED":
            context.wait(Duration.from_seconds(120))

            def check_status(_, tid=task_id):
                response = logs_client.describe_export_tasks(taskId=tid)
                tasks = response.get("exportTasks", [])

                if not tasks:
                    raise Exception(f"Export task not found: {tid}")

                current_status = tasks[0]["status"]["code"]

                if current_status in ["FAILED", "CANCELLED"]:
                    message = tasks[0]["status"].get("message", "Unknown error")
                    raise Exception(f"Export task {current_status}: {message}")

                return current_status

            status = context.step(check_status, name=f"check-{task_id}")

        results.append({
            "logGroupName": log_group_name,
            "taskId": task_id,
            "status": "COMPLETED",
        })

    return {
        "status": "COMPLETED",
        "exportedCount": len(results),
        "results": results,
    }
