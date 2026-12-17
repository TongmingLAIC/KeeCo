export function writingSkills(language: string) {
  const zh = language.startsWith('zh');
  return [
    {
      key: 'decision-brief',
      name: zh ? '经营决策简报' : 'Decision brief',
      description: zh
        ? '给要做选择的人看。逐项算清差距，指出哪条新证据可能改变建议。'
        : 'Show the decision maker the gap for each option and what would change the recommendation.',
      example: zh
        ? '建议1月周五夜读仅江湾店续办，南园店暂不续办\n\n销售额=进店人次×成交率×客单价。两店客单价均为150元，持平。江湾店进店640人次、成交率30%；南园店进店400人次、成交率20%。差距来自客流和成交率。\n\n延时段销售中，有多少只是原有顾客推迟到店，目前无法区分，所以3,680元不能视为净增量。'
        : 'For Friday nights in January, keep Jiangwan open late and pause Nanyuan.\n\nBoth stores averaged 150 yuan per sale. Jiangwan drew 640 visits and converted 30% to sales. Nanyuan had 400 visits and converted 20%. Both traffic and conversion matter.\n\nWithout a comparison day, we cannot count all 3,680 yuan as additional earnings.'
    },
    {
      key: 'field-brief',
      name: zh ? '一线行动稿' : 'Field brief',
      description: zh
        ? '给当班的人用。按开工、交接和例外情况写清谁在什么时候做什么。'
        : 'Give staff a sequence of duties, handoffs and exceptions for their shift.',
      example: zh
        ? '1. 座位满了还能进来吗？\n“可以。满座时也能继续选书，书区和收银台开放到22:00。”\n\n2. 几点停止入场？咖啡吧供应到几点？\n“21:30停止入场，22:00闭店；咖啡吧供应到20:00。”'
        : '1. Can I come in if all the seats are taken?\n“Yes. You can still browse, and the bookshop and checkout stay open until 22:00.”\n\n2. When is last entry? How late can I order coffee?\n“Last entry is at 21:30. We close at 22:00 and serve coffee until 20:00.”'
    },
    {
      key: 'customer-letter',
      name: zh ? '客户说明信' : 'Customer letter',
      description: zh
        ? '给受影响的客户看。从对方的行程和疑问出发，写明能做什么、有哪些限制。'
        : 'Tell customers what changes for them, what they can do and which limits apply.',
      example: zh
        ? '亲爱的读者：\n\n有读者留言说：“下班以后终于赶得上了。”想到这句话，我们把这个消息早点告诉你：12月18日周五，江湾店营业到22:00。\n\n当晚21:30停止入场，已经在店里的读者可以继续选书，到22:00闭店。书区和收银台照常开放，咖啡吧20:00结束。入场免费，不用预约；就算座位坐满了，也可以继续在书区选书。'
        : 'Dear reader,\n\n“I can finally get here after work,” one reader told us. We wanted to let you know that Jiangwan will be open until 22:00 on Friday, December 18.\n\nPlease come in before 21:30. You can browse and pay until closing. The café closes at 20:00. Entry is free and there is no need to book. If all seats are taken, you are still welcome to browse.'
    }
  ] as const;
}
