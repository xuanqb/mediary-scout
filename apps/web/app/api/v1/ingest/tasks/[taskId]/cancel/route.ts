import { connection, NextResponse, type NextRequest } from "next/server";
import {
  IngestRequestError,
  cancelIngestWashTask,
  parseIngestCancelMode,
  toIngestTaskData,
} from "../../../../../../../lib/ingest-api/service";

/** USAPI wash cancel entrypoint. Internal network only, no auth. */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ taskId: string }> },
) {
  await connection();
  const { taskId } = await context.params;
  if (!taskId) {
    return NextResponse.json(
      {
        code: 400,
        message: "task_id 缺失",
        data: { error_code: "INVALID_ARGUMENT", retryable: false },
      },
      { status: 400 },
    );
  }

  let body: unknown = undefined;
  const rawText = await request.text();
  if (rawText.trim()) {
    try {
      body = JSON.parse(rawText);
    } catch {
      return NextResponse.json(
        {
          code: 400,
          message: "请求体必须是 JSON",
          data: { error_code: "INVALID_ARGUMENT", retryable: false },
        },
        { status: 400 },
      );
    }
  }

  try {
    const mode = parseIngestCancelMode(body);
    const result = await cancelIngestWashTask(taskId, { mode });
    return NextResponse.json({
      code: 200,
      message: result.alreadyCancelled ? "洗版已取消" : result.task.message || "已取消洗版",
      data: {
        ...toIngestTaskData(result.task),
        cancelled: result.cancelled,
        already_cancelled: result.alreadyCancelled,
        untracked: result.untracked,
      },
    });
  } catch (error) {
    if (error instanceof IngestRequestError) {
      return NextResponse.json(
        {
          code: error.status,
          message: error.message,
          data: { error_code: error.code, retryable: error.retryable },
        },
        { status: error.status },
      );
    }
    console.error(`[ingest] cancel failed for ${taskId}: ${String(error)}`);
    return NextResponse.json(
      {
        code: 500,
        message: "服务内部错误",
        data: { error_code: "INTERNAL_ERROR", retryable: true },
      },
      { status: 500 },
    );
  }
}
