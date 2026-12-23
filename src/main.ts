import {appContext} from 'rapp'
import {CinemaApp} from './app/cinema.ts'
import {bindGlasses, GlassesScene} from './ui/GlassesScene.ts'
import {bindPhone, PhoneScene} from './ui/PhoneScene.ts'

export async function main(_argv: string[]): Promise<void> {
  const app = new CinemaApp()
  bindPhone(app)
  bindGlasses(app)
  await appContext.runScene(PhoneScene, {on: 'phone'})
  // 眼镜麦克风要等眼镜画面起来才能用，所以先起画面，再让应用去听
  app.openGlasses = () => appContext.runScene(GlassesScene, {on: 'glasses'})
  void app.glassesUp()
  appContext.onSceneVisibilityChanged(change => { if (change.visible && change.target === 'phone') app.wake() })
  await app.init()
}
