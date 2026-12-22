import { fileURLToPath } from 'node:url'
import { openLibrary } from '../server/storage.js'

const library = await openLibrary(process.env.LYRIC_DATA_DIR || fileURLToPath(new URL('../data/', import.meta.url)))
try {
  const count = library.restoreBackup()
  console.log('已从上一次备份恢复 ' + count + ' 首歌曲。请重新配置密钥和分享链接。')
} finally {
  library.close()
}
