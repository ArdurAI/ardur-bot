import type { OutsideSource } from "@ardurbot/core";
import { outsideSource } from "@ardurbot/core";
import type { Prisma } from "./client.js";

/** What a run that continues other runs takes over from them. */
export type InheritedRunSource = {
  outsideSource?: OutsideSource;
  readPrivate?: true;
  remoteDeviceGrantIds?: string[];
  remoteRootTaskId?: string;
};

/**
 * A run that continues a request from outside keeps that source, so it asks the owner before it
 * changes anything, like the run it came from. One that continues a run that knows something from
 * the owner's notes or files asks before it sends anything to other people. One that continues the
 * task of a paired device or chat account keeps the limits of that device.
 */
export async function inheritedRunSource(
  tx: Prisma.TransactionClient,
  runIds: readonly (string | null | undefined)[],
): Promise<InheritedRunSource> {
  const ids = runIds.filter((id): id is string => Boolean(id));
  if (!ids.length) return {};
  const runs = await tx.run.findMany({
    where: { id: { in: ids } },
    select: {
      trigger: true,
      outsideSource: true,
      readPrivate: true,
      taskId: true,
      originDeviceGrantId: true,
      remoteDeviceGrantIds: true,
      remoteRootTaskId: true,
      sourceMessage: { select: { blocks: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const source = runs.map(outsideSource).find(Boolean);
  const limited = runs
    .map((run) => ({
      devices: [run.originDeviceGrantId, ...(run.remoteDeviceGrantIds ?? [])].filter(
        (id): id is string => Boolean(id),
      ),
      rootTaskId: run.remoteRootTaskId ?? run.taskId,
    }))
    .filter((run) => run.devices.length > 0);
  return {
    ...(source ? { outsideSource: source } : {}),
    ...(runs.some((run) => run.readPrivate) ? { readPrivate: true as const } : {}),
    ...(limited[0]
      ? {
          remoteDeviceGrantIds: [...new Set(limited.flatMap((run) => run.devices))],
          remoteRootTaskId: limited[0].rootTaskId,
        }
      : {}),
  };
}
