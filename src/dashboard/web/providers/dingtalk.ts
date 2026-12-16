/** Public plugin provider metadata. Shared host profile/session actions are not
 * exposed for DingTalk; management lives only at the fixed plugin route. */
export const dingtalkProvider = {
  id: 'dingtalk',
  nameKey: 'provider.dingtalk',
  route: '#/plugins/dingtalk',
  botKey: (row: { providerBotId?: unknown }) => `dingtalk:${String(row.providerBotId ?? '')}`,
  botKeyPrefix: 'dingtalk:',
  session: { controlledWrites: true, createSession: false },
  deployment: { groupsNavigation: false, createSession: false },
  profile: {
    customRoute: '#/plugins/dingtalk',
    sharedSections: false,
    sharedActions: false,
  },
} as const;
