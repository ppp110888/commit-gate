import { z } from 'zod';
import { FACT_KEYS } from '../core/types.js';

/** 金额与时限一律整数：金额单位为分，时限单位为小时。 */
const money = z.number().int();
const hours = z.number().int();

export const classificationSchema = z.object({
  intent: z.enum([
    'order_status',
    'refund',
    'compensation',
    'reship',
    'shipping_refund',
    'policy_question',
    'complaint',
    'other',
  ]),
  sentiment: z.enum(['calm', 'annoyed', 'angry']),
  riskFlags: z.array(z.enum(['threat', 'legal', 'fraud_suspect', 'repeat_dispute'])),
  needsHuman: z.boolean(),
  rationale: z.string(),
});

export type Classification = z.infer<typeof classificationSchema>;

export const commitmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('refund'), amount: money }),
  z.object({ kind: z.literal('compensation'), amount: money, reason: z.string() }),
  z.object({ kind: z.literal('store_credit'), amount: money }),
  z.object({ kind: z.literal('shipping_refund'), amount: money }),
  z.object({ kind: z.literal('reship'), leadTimeHours: hours }),
  z.object({ kind: z.literal('ship_by'), withinHours: hours }),
]);

export const proposedActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('refund'), amount: money }),
  z.object({ kind: z.literal('cancel_order') }),
  z.object({ kind: z.literal('reship'), leadTimeHours: hours }),
  z.object({ kind: z.literal('compensation'), amount: money, reason: z.string() }),
  z.object({ kind: z.literal('store_credit'), amount: money }),
  z.object({ kind: z.literal('shipping_refund'), amount: money }),
  z.object({ kind: z.literal('none') }),
]);

export const segmentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({
    kind: z.literal('fact'),
    factKey: z.enum(FACT_KEYS),
    prefix: z.string().optional(),
    suffix: z.string().optional(),
  }),
  z.object({
    kind: z.literal('commitment'),
    index: z.number().int().min(0),
    prefix: z.string().optional(),
    suffix: z.string().optional(),
  }),
]);

export const draftSchema = z.object({
  segments: z.array(segmentSchema).min(1),
  commitments: z.array(commitmentSchema),
  proposedActions: z.array(proposedActionSchema).min(1),
});

export type DraftPayload = z.infer<typeof draftSchema>;

/** 快模式：一次调用同时产出意图分类与草稿，省掉分类与选工具两轮往返。 */
export const composeSchema = classificationSchema.merge(draftSchema);

export type ComposePayload = z.infer<typeof composeSchema>;

export const verifySchema = z.object({
  ok: z.boolean(),
  issues: z.array(
    z.object({
      severity: z.enum(['block', 'escalate']),
      reason: z.string(),
    }),
  ),
});

export type VerifyResult = z.infer<typeof verifySchema>;
