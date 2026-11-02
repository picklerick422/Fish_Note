import { AbilityConstant, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { resumeMemoryEngine } from '../memory/MemoryEngine';

const DOMAIN = 0x0000;

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    try {
      this.context.getApplicationContext().setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
    } catch (err) {
      hilog.error(DOMAIN, 'testTag', 'Failed to set colorMode. Cause: %{public}s', JSON.stringify(err));
    }
    // 上次退出原因（被杀感知）：进程被系统/用户/崩溃结束后，诊断里能看到原因而不是「莫名停摆」
    try {
      const exitText: string = launchParam.lastExitReason.toString();
      const exitMessage: string = launchParam.lastExitMessage;
      const combined: string = exitText + (exitMessage !== '' ? ':' + exitMessage : '');
      AppStorage.setOrCreate<string>('fishLastExitReason', combined);
      hilog.warn(DOMAIN, 'testTag', 'lastExitReason=%{public}s msg=%{public}s', exitText, exitMessage);
    } catch (e) {
      hilog.warn(DOMAIN, 'testTag', 'read lastExitReason failed: %{public}s', JSON.stringify(e));
    }
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onCreate');
  }

  onDestroy(): void {
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onDestroy');
    // 保活清理：应用销毁时停止长时任务，避免通知残留
    try { backgroundTaskManager.stopBackgroundRunning(this.context).catch(() => {}) } catch {}
  }

  /**
   * 已运行状态下再次被拉起（悬浮窗的「确认今日记忆 / 打开」用 startAbility + uri）：
   * 把 uri 写进 AppStorage，Index 页面转发给 Web 由前端路由消费。
   */
  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    try {
      const uri: string | undefined = want.uri
      if (uri !== undefined && uri.indexOf('fishnote://') === 0) {
        AppStorage.setOrCreate<string>('fishMemoryDeepLink', uri)
      }
    } catch (e) {
      hilog.warn(DOMAIN, 'testTag', 'onNewWant uri forward failed: %{public}s', JSON.stringify(e));
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onWindowStageCreate');

    // 启用系统级窗口尺寸/位置记忆（API 14+），在 loadContent 之前调用，确保窗口以记忆尺寸创建，消灭闪烁。
    // 记忆规则：自由窗口保存尺寸+位置，最大化/全屏保留状态，分屏保留切分前的自由窗口尺寸。
    // 不支持自由窗口的设备上调用不报错不生效，窗口以默认尺寸启动。
    try {
      windowStage.setWindowRectAutoSave(true);
      hilog.info(DOMAIN, 'testTag', 'Window rect auto-save enabled');
    } catch (_e) {
      // 设备不支持（非自由窗口模式等），静默跳过
    }

    windowStage.loadContent('pages/Index', async (err) => {
      if (err.code) {
        hilog.error(DOMAIN, 'testTag', 'Failed to load the content. Cause: %{public}s', JSON.stringify(err));
        return;
      }
      hilog.info(DOMAIN, 'testTag', 'Succeeded in loading the content.');

      const mainWindow = windowStage.getMainWindowSync();

      // 沉浸式窗口配置
      try {
        mainWindow.setWindowDecorVisible(false);
        await mainWindow.setWindowLayoutFullScreen(true);
        await mainWindow.setWindowSystemBarProperties({
          statusBarColor: '#00000000',
          navigationBarColor: '#00000000',
          statusBarContentColor: '#000000',
          navigationBarContentColor: '#000000',
        });
        try {
          const btnRect = mainWindow.getTitleButtonRect();
          AppStorage.setOrCreate('titleButtonRect', btnRect);
          mainWindow.on('windowTitleButtonRectChange', (rect: window.TitleButtonRect) => {
            AppStorage.setOrCreate('titleButtonRect', rect);
          });
        } catch (e2) {
          AppStorage.setOrCreate('titleButtonRect', {
            right: 0, top: 0, width: 138, height: 40
          } as window.TitleButtonRect);
        }
        AppStorage.setOrCreate<window.Window>('mainWindow', mainWindow);
        hilog.info(DOMAIN, 'testTag', 'Window configured for immersive edge-to-edge');
      } catch (e) {
        const err2 = e as BusinessError;
        hilog.error(DOMAIN, 'testTag',
          'Immersive window config failed. Code: %{public}d, msg: %{public}s',
          err2.code, err2.message);
      }
    });
  }

  onWindowStageDestroy(): void {
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onWindowStageDestroy');
    // 注销 onWindowStageCreate 中注册的标题按钮区域变化监听，
    // 避免 stage 反复创建/销毁（多窗口等场景）时监听器累积造成泄漏
    try {
      const mainWindow = AppStorage.get<window.Window>('mainWindow');
      if (mainWindow) {
        mainWindow.off('windowTitleButtonRectChange');
      }
    } catch (e) {
      const err = e as BusinessError;
      hilog.warn(DOMAIN, 'testTag', 'off windowTitleButtonRectChange failed: %{public}d %{public}s', err.code, err.message);
    }
  }

  onForeground(): void {
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onForeground');
    // 通知 Index 页面回前台：原生侧立即体检长时任务与采集定时器并自愈。
    // 系统休眠或后台被收回后，进程内标志不会自己变 false，必须主动补一次。
    AppStorage.setOrCreate('fishAppForeground', Date.now());
    // 原生侧兜底自愈：引擎被系统/用户/崩溃打断后，回前台立刻按已落盘配置重新拉起（不等 Web 桥）
    try {
      void resumeMemoryEngine(this.context);
    } catch (e) {
      hilog.warn(DOMAIN, 'testTag', 'resumeMemoryEngine failed: %{public}s', JSON.stringify(e));
    }
  }

  onBackground(): void {
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onBackground');
    // 通知 Index 页面退后台（@StorageProp+@Watch 监听）：触发 localStorage 自动快照，
    // 防止后续「系统清理缓存」清掉 ArkWeb cache 目录内的 DOM Storage 造成数据丢失
    AppStorage.setOrCreate('fishAppBackground', Date.now());
  }
}
