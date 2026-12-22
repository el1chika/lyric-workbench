// Initial empty seed database with one editable default group preset

const DEFAULT_MEMBERS = [
  { id: 'm1', name: '成员 1', color: '#f5bebe', shortName: '1' },
  { id: 'm2', name: '成员 2', color: '#fde0c2', shortName: '2' },
  { id: 'm3', name: '成员 3', color: '#d9d9d9', shortName: '3' },
  { id: 'm4', name: '成员 4', color: '#d9c9ee', shortName: '4' },
  { id: 'm5', name: '成员 5', color: '#b8e6c6', shortName: '5' }
];

export function createSeedDB() {
  const now = new Date().toISOString();
  return {
    version: 1,
    groups: [
      {
        id: 'grp_default',
        name: '默认团体',
        description: '默认成员预设（可在团体管理中随时修改名称与代表色）',
        members: DEFAULT_MEMBERS.map(m => ({ ...m })),
        createdAt: now
      }
    ],
    songs: [],
    customDict: [],
    settings: {
      reviewerName: '',
      llm: {
        endpoint: '',
        apiKey: '',
        model: 'gpt-4o-mini'
      }
    }
  };
}
