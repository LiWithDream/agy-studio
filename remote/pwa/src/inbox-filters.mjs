import { readStoredPref, writeStoredPref } from './mobile-appearance.mjs';

function inboxFilter(key, options) {
  const normalize = (id) => options.some((option) => option.id === id) ? id : 'all';
  return {
    options,
    load: () => normalize(readStoredPref(key, 'all')),
    save(id) {
      const value = normalize(id);
      writeStoredPref(key, value);
      return value;
    },
  };
}

export const codexInboxFilter = inboxFilter('rc:codexInboxFilter', [
  { id: 'all', label: '全部' },
  { id: 'pending', label: '待处理' },
  { id: 'question', label: '等待回答' },
  { id: 'approval', label: '待审批' },
  { id: 'handled', label: '已处理' },
]);

export const agyInboxFilter = inboxFilter('agy_remote_inbox_filter_v1', [
  { id: 'all', label: '全部' },
  { id: 'pending', label: '待处理' },
  { id: 'blocking', label: '阻塞决策' },
  { id: 'alerts', label: '告警与审查' },
  { id: 'landable', label: '可合入回执' },
  { id: 'handled', label: '已处理' },
  { id: 'dismissed', label: '已隐藏' },
]);
