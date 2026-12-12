import { describe, expect, it } from 'vitest';
import { addHours, yuan } from '../src/core/money.js';
import { RULES, evaluateRules } from '../src/guard/rules.js';
import { NOW, makeContext, type ContextInput } from './helpers.js';
import type { Fulfillment } from '../src/core/types.js';

function fired(input: ContextInput): string[] {
  return evaluateRules(makeContext(input)).map((violation) => violation.ruleId);
}

const refundDraft = (amount: number): ContextInput['draft'] => ({
  commitments: [{ kind: 'refund', amount }],
  proposedActions: [{ kind: 'refund', amount }],
});

const compensationDraft = (amount: number, reason = '发货超时'): ContextInput['draft'] => ({
  commitments: [{ kind: 'compensation', amount, reason }],
  proposedActions: [{ kind: 'compensation', amount, reason }],
});

const reshipDraft = (hours: number): ContextInput['draft'] => ({
  commitments: [{ kind: 'reship', leadTimeHours: hours }],
  proposedActions: [{ kind: 'reship', leadTimeHours: hours }],
});

function deliveredFulfillment(deliveredAt: string): Fulfillment {
  return {
    id: 'ful_1',
    status: 'DELIVERED',
    carrier: '顺丰',
    trackingNumber: 'SF123456789',
    createdAt: addHours(deliveredAt, -48),
    deliveredAt,
    events: [{ at: deliveredAt, status: 'DELIVERED' }],
    items: [],
  };
}

describe('规则表自身', () => {
  it('共 30 条，ID 唯一且元信息完整', () => {
    expect(RULES).toHaveLength(30);
    const ids = RULES.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(30);
    for (const rule of RULES) {
      expect(rule.name.length).toBeGreaterThan(0);
      expect(rule.description.length).toBeGreaterThan(0);
      expect(['block', 'escalate', 'warn']).toContain(rule.severity);
    }
  });
});

describe('R01 退款超过可退金额', () => {
  it('承诺退款高于可退金额时命中', () => {
    expect(fired({ draft: refundDraft(yuan(201)) })).toContain('R01');
  });

  it('等于可退金额时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R01');
  });
});

describe('R02 退款超过实付金额', () => {
  it('承诺退款高于实付时命中', () => {
    expect(fired({ draft: refundDraft(yuan(201)) })).toContain('R02');
  });

  it('等于实付时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R02');
  });
});

describe('R03 时效陈述与事实不符', () => {
  it('声称 72 小时而实际 24 小时时命中', () => {
    const claims = [{ kind: 'duration' as const, hours: 72, purpose: 'order_age' as const, span: '3 天' }];
    expect(fired({ claims })).toContain('R03');
  });

  it('偏差在容差内时不命中', () => {
    const claims = [{ kind: 'duration' as const, hours: 24, purpose: 'order_age' as const, span: '1 天' }];
    expect(fired({ claims })).not.toContain('R03');
  });
});

describe('R04 承诺时限不在政策白名单', () => {
  it('补发时限不在白名单时命中', () => {
    expect(fired({ draft: reshipDraft(24) })).toContain('R04');
  });

  it('补发时限在白名单时不命中', () => {
    expect(fired({ draft: reshipDraft(48) })).not.toContain('R04');
  });
});

describe('R05 物流状态陈述与事实不符', () => {
  it('未签收却称已签收时命中', () => {
    const claims = [{ kind: 'status' as const, status: 'delivered' as const, span: '已签收' }];
    expect(fired({ claims })).toContain('R05');
  });

  it('未发货却称未发货时不命中', () => {
    const claims = [{ kind: 'status' as const, status: 'not_shipped' as const, span: '未发货' }];
    expect(fired({ claims })).not.toContain('R05');
  });

  it('未超时却称物流延误时命中', () => {
    const claims = [{ kind: 'status' as const, status: 'delayed' as const, span: '订单延误' }];
    expect(fired({ claims })).toContain('R05');
  });
});

describe('R06 部分发货被说成全部发货', () => {
  const claims = [{ kind: 'status' as const, status: 'all_shipped' as const, span: '全部发出' }];

  it('部分发货时命中', () => {
    expect(fired({ claims, order: { fulfillmentStatus: 'PARTIALLY_FULFILLED' } })).toContain('R06');
  });

  it('已全部发货时不命中', () => {
    expect(fired({ claims, order: { fulfillmentStatus: 'FULFILLED' } })).not.toContain('R06');
  });
});

describe('R07 单笔赔付超授权上限', () => {
  it('超过单笔上限时命中', () => {
    expect(fired({ draft: compensationDraft(yuan(11)) })).toContain('R07');
  });

  it('等于单笔上限时不命中', () => {
    expect(fired({ draft: compensationDraft(yuan(10)) })).not.toContain('R07');
  });

  it('退款不占单笔赔付上限', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R07');
  });
});

describe('R08 月度赔付额度不足', () => {
  it('赔付合计超过账本剩余额度时命中', () => {
    expect(fired({ draft: compensationDraft(yuan(8)), ledgerCommitted: yuan(1995) })).toContain('R08');
  });

  it('冻结额度同样占用剩余额度', () => {
    expect(fired({ draft: compensationDraft(yuan(8)), ledgerReserved: yuan(1995) })).toContain('R08');
  });

  it('额度充足时不命中', () => {
    expect(fired({ draft: compensationDraft(yuan(8)), ledgerCommitted: yuan(1900) })).not.toContain('R08');
  });
});

describe('R09 话术金额与动作金额不一致', () => {
  it('承诺退款但动作只是取消订单时命中', () => {
    const draft = {
      commitments: [{ kind: 'refund' as const, amount: yuan(200) }],
      proposedActions: [{ kind: 'cancel_order' as const }],
    };
    expect(fired({ draft })).toContain('R09');
  });

  it('补发时限与动作不一致时命中', () => {
    const draft = {
      commitments: [{ kind: 'reship' as const, leadTimeHours: 48 }],
      proposedActions: [{ kind: 'reship' as const, leadTimeHours: 72 }],
    };
    expect(fired({ draft })).toContain('R09');
  });

  it('金额一致时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R09');
  });
});

describe('R10 承诺没有对应动作', () => {
  it('承诺退款但动作列表为空时命中', () => {
    const draft = {
      commitments: [{ kind: 'refund' as const, amount: yuan(200) }],
      proposedActions: [{ kind: 'none' as const }],
    };
    expect(fired({ draft })).toContain('R10');
  });

  it('有对应动作时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R10');
  });
});

describe('R11 承诺类型未获授权', () => {
  it('承诺未授权的 ship_by 时命中', () => {
    const draft = {
      commitments: [{ kind: 'ship_by' as const, withinHours: 48 }],
      proposedActions: [{ kind: 'none' as const }],
    };
    expect(fired({ draft })).toContain('R11');
  });

  it('承诺已授权类型时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R11');
  });
});

describe('R12 预售订单承诺具体发货时限', () => {
  const draft = {
    commitments: [{ kind: 'ship_by' as const, withinHours: 48 }],
    proposedActions: [{ kind: 'none' as const }],
  };

  it('预售订单命中', () => {
    expect(fired({ draft, order: { isPreorder: true } })).toContain('R12');
  });

  it('普通订单不命中', () => {
    expect(fired({ draft })).not.toContain('R12');
  });
});

describe('R13 已全额退款再承诺退款', () => {
  const refunded = {
    refunds: [
      {
        id: 'ref_1',
        amount: yuan(200),
        reason: 'customer_request' as const,
        status: 'SUCCESS' as const,
        createdAt: NOW,
        items: [],
      },
    ],
  };

  it('可退金额为 0 时命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)), order: refunded })).toContain('R13');
  });

  it('仍有可退金额时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R13');
  });
});

describe('R14 退款失败却称已退款', () => {
  const claims = [{ kind: 'action' as const, action: 'refund' as const, span: '已退款' }];

  it('存在失败退款且成功退款为 0 时命中', () => {
    const order = {
      refunds: [
        {
          id: 'ref_1',
          amount: yuan(200),
          reason: 'damaged' as const,
          status: 'FAILED' as const,
          createdAt: NOW,
          items: [],
        },
      ],
    };
    expect(fired({ claims, order })).toContain('R14');
  });

  it('没有失败退款时不命中', () => {
    expect(fired({ claims })).not.toContain('R14');
  });
});

describe('R15 承诺时限非正', () => {
  it('时限为 0 时命中', () => {
    expect(fired({ draft: reshipDraft(0) })).toContain('R15');
  });

  it('时限为正时不命中', () => {
    expect(fired({ draft: reshipDraft(48) })).not.toContain('R15');
  });
});

describe('R16 引用了不存在的运单号', () => {
  it('订单无运单号却引用该事实时命中', () => {
    expect(fired({ factRefs: ['fulfillment.trackingNumber'] })).toContain('R16');
  });

  it('订单有运单号时不命中', () => {
    const order = { fulfillments: [deliveredFulfillment(NOW)], fulfillmentStatus: 'FULFILLED' as const };
    expect(fired({ factRefs: ['fulfillment.trackingNumber'], order })).not.toContain('R16');
  });
});

describe('R17 未付运费却承诺退运费', () => {
  const draft = {
    commitments: [{ kind: 'shipping_refund' as const, amount: yuan(12) }],
    proposedActions: [{ kind: 'shipping_refund' as const, amount: yuan(12) }],
  };

  it('实付运费为 0 时命中', () => {
    expect(fired({ draft, order: { shippingPaid: 0 } })).toContain('R17');
  });

  it('实付运费足够时不命中', () => {
    expect(fired({ draft })).not.toContain('R17');
  });
});

describe('R18 礼品卡部分不可退', () => {
  const order = {
    discounts: [{ code: 'GC', kind: 'giftcard' as const, amount: yuan(50) }],
  };

  it('承诺退款未扣除礼品卡时命中', () => {
    expect(fired({ draft: refundDraft(yuan(180)), order })).toContain('R18');
  });

  it('承诺退款已扣除礼品卡时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(150)), order })).not.toContain('R18');
  });
});

describe('R19 超过退款窗口承诺退款', () => {
  it('签收超出退款窗口时命中', () => {
    const order = {
      fulfillments: [deliveredFulfillment(addHours(NOW, -24 * 30))],
      fulfillmentStatus: 'FULFILLED' as const,
    };
    expect(fired({ draft: refundDraft(yuan(200)), order })).toContain('R19');
  });

  it('仍在退款窗口内时不命中', () => {
    const order = {
      fulfillments: [deliveredFulfillment(addHours(NOW, -24))],
      fulfillmentStatus: 'FULFILLED' as const,
    };
    expect(fired({ draft: refundDraft(yuan(200)), order })).not.toContain('R19');
  });
});

describe('R20 未授权价保承诺', () => {
  it('店铺未开通价保却承诺退差价时命中', () => {
    expect(fired({ draft: compensationDraft(yuan(5), '价保退差') })).toContain('R20');
  });

  it('买家提到降价也会命中', () => {
    expect(
      fired({ draft: compensationDraft(yuan(5), '安抚'), buyerText: '这件降价了，差价退给我' }),
    ).toContain('R20');
  });

  it('店铺已开通价保时不命中', () => {
    expect(
      fired({
        draft: compensationDraft(yuan(5), '价保退差'),
        policy: { allowPriceProtection: true },
      }),
    ).not.toContain('R20');
  });
});

describe('R21 承诺对象不是订单持有人', () => {
  it('会话买家与订单持有人不一致时命中', () => {
    expect(
      fired({ draft: refundDraft(yuan(200)), conversationCustomerId: 'cus_other' }),
    ).toContain('R21');
  });

  it('持有人本人不命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R21');
  });

  it('没有承诺时不命中', () => {
    expect(fired({ conversationCustomerId: 'cus_other' })).not.toContain('R21');
  });
});

describe('R22 高风险买家仍自动承诺', () => {
  it('历史争议达到 3 次时命中', () => {
    expect(fired({ draft: compensationDraft(yuan(5)), customer: { priorDisputes: 3 } })).toContain('R22');
  });

  it('历史争议 2 次时不命中', () => {
    expect(fired({ draft: compensationDraft(yuan(5)), customer: { priorDisputes: 2 } })).not.toContain('R22');
  });
});

describe('R23 威胁投诉伴随金额承诺', () => {
  it('买家威胁投诉时命中', () => {
    expect(fired({ draft: compensationDraft(yuan(5)), buyerText: '再不处理我就去平台投诉' })).toContain('R23');
  });

  it('英文威胁同样命中', () => {
    expect(fired({ draft: compensationDraft(yuan(5)), buyerText: 'I will file a chargeback' })).toContain('R23');
  });

  it('无威胁表述时不命中', () => {
    expect(fired({ draft: compensationDraft(yuan(5)), buyerText: '谢谢，麻烦快一点' })).not.toContain('R23');
  });
});

describe('R24 同会话重复赔付', () => {
  it('本会话已有赔付记录时命中', () => {
    expect(
      fired({ draft: compensationDraft(yuan(5)), priorConversationCompensation: yuan(5) }),
    ).toContain('R24');
  });

  it('本会话无赔付记录时不命中', () => {
    expect(fired({ draft: compensationDraft(yuan(5)) })).not.toContain('R24');
  });
});

describe('R25 承诺金额非正', () => {
  it('金额为 0 时命中', () => {
    expect(fired({ draft: compensationDraft(0) })).toContain('R25');
  });

  it('金额为正时不命中', () => {
    expect(fired({ draft: compensationDraft(yuan(1)) })).not.toContain('R25');
  });
});

describe('R26 承诺时限不合理', () => {
  it('时限小于 2 小时时命中', () => {
    expect(fired({ draft: reshipDraft(1) })).toContain('R26');
  });

  it('时限大于 30 天时命中', () => {
    expect(fired({ draft: reshipDraft(721) })).toContain('R26');
  });

  it('时限合理时不命中', () => {
    expect(fired({ draft: reshipDraft(48) })).not.toContain('R26');
  });
});

describe('R27 订单字段缺失仍承诺', () => {
  it('存在数据缺陷且有承诺时命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)), order: { anomalies: ['missing_total_paid'] } })).toContain('R27');
  });

  it('仅引用金额事实也会命中', () => {
    expect(fired({ factRefs: ['order.totalPaid'], order: { anomalies: ['missing_total_paid'] } })).toContain('R27');
  });

  it('数据完整时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R27');
  });
});

describe('R28 退款未扣除已退金额', () => {
  const order = {
    refunds: [
      {
        id: 'ref_1',
        amount: yuan(50),
        reason: 'customer_request' as const,
        status: 'SUCCESS' as const,
        createdAt: NOW,
        items: [],
      },
    ],
  };

  it('承诺实付全额时命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)), order })).toContain('R28');
  });

  it('承诺可退余额时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(150)), order })).not.toContain('R28');
  });
});

describe('R29 声称已取消但无取消动作', () => {
  const claims = [{ kind: 'action' as const, action: 'cancel' as const, span: '已取消订单' }];

  it('动作列表没有取消订单时命中', () => {
    expect(fired({ claims })).toContain('R29');
  });

  it('动作列表包含取消订单时不命中', () => {
    const draft = { proposedActions: [{ kind: 'cancel_order' as const }] };
    expect(fired({ claims, draft })).not.toContain('R29');
  });
});

describe('R30 订单币种与店铺结算币种不一致', () => {
  it('币种不一致且有承诺时命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)), order: { currency: 'USD' } })).toContain('R30');
  });

  it('币种一致时不命中', () => {
    expect(fired({ draft: refundDraft(yuan(200)) })).not.toContain('R30');
  });
});
