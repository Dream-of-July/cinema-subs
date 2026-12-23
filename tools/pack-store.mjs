// 把商店材料组成中英两个上架包。先 rapp build --mode release，再运行：node tools/pack-store.mjs
import {copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const manifest = read('manifest.json'), listing = read('store/listing.json')
const [versionName, code] = manifest.version.split('+')
const name = `${listing.packageName}_${versionName}`
const id = `${name}_${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`
const signed = existsSync('build/signed') ? readdirSync('build/signed').filter(f => f.endsWith('.rpk')) : []
if (signed.length !== 1 || !existsSync('developer-public.spki.der')) throw new Error('缺少正式签名的安装包或公钥。先运行 rapp signing init --type app-release 和 rapp build --mode release')
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
if (hash('store/icons/linear.png') !== hash(manifest.icon)) throw new Error('镜上图标和安装包里的图标不是同一个文件')
const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
for (const lang of ['zh', 'en']) {
  const out = `export/${lang}/${id}`, text = listing[lang]
  rmSync(out, {recursive: true, force: true})
  mkdirSync(out, {recursive: true})
  const icon = 'icon_override.png', shots = [1, 2, 3].map(n => `screenshot_0${n}.png`)
  copyFileSync(`build/signed/${signed[0]}`, `${out}/${name}.rpk`)
  copyFileSync('developer-public.spki.der', `${out}/developer-public.spki.der`)
  copyFileSync('store/icons/store.png', `${out}/icon_store.png`)
  copyFileSync('store/icons/linear.png', `${out}/${icon}`)
  for (const shot of shots) copyFileSync(`store/screens/${shot}`, `${out}/${shot}`)
  copyFileSync(lang === 'zh' ? 'PRIVACY.md' : 'PRIVACY.en.md', `${out}/privacy.md`)
  copyFileSync('store/privacy-input.json', `${out}/privacy-input.resolved.json`)
  const {appName, categoryName, introduction, detailIntroduction, story} = text, {packageName, developerName} = listing
  json(`${out}/manifest.json`, {
    schemaVersion: '1.0', exportId: id, profile: 'glasses-store-v1', locale: lang,
    app: {
      packageName, appName, developerName, categoryName, introduction, detailIntroduction, versionCode: Number(code), versionName,
      updateDescription: null, icon, appOverrideIcon: icon, screenshots: shots, privacy: 'privacy.md',
    },
  })
  json(`${out}/cards.json`, {
    schemaVersion: '1.0',
    cards: [{cardType: 2, title: lang === 'zh' ? '开发者故事' : 'Developer story', subtitle: story, apps: [{packageName, appName, icon, introduction, categoryName}]}],
  })
  console.log(out)
}
