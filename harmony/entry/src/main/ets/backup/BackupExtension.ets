/**
 * 鱼记「备份恢复扩展能力」——把数据接进系统「备份恢复框架」，从而上华为云空间。
 *
 * ## 为什么需要这个类
 * 系统级备份（华为云空间「云备份」、数据克隆、换机迁移）统一由「备份恢复框架」调度，
 * 而框架**只备份应用主动声明接入的数据**：`backup_config.json` 里 `allowToBackupRestore`
 * 默认就是 false，不接入 = 用户的云备份里根本不会有鱼记的数据。接入的硬性条件就是
 * 本文件（type=backup 的 ExtensionAbility）+ `resources/base/profile/backup_config.json`
 * + `module.json5` 的 extensionAbilities 注册，三者缺一不可。
 *
 * ## 为什么这里是"空实现"
 * 官方《应用接入数据备份恢复》：「如果没有特殊要求可以空实现，则备份恢复服务会按照
 * 统一的备份恢复数据规则进行备份恢复」——即按 backup_config.json 的 includes 列表
 * 搬运文件。鱼记需要被搬运的内容由壳侧 Index.ets 在每次自动快照时同步写入
 * `filesDir/fishnote-cloud/latest.json`（见 Index.ets 的「华为云空间备份」段），
 * 所以本扩展**不需要自己碰文件系统**：
 *
 * - 不在这里做「备份前把最新快照复制过去」：onBackup/onBackupEx 跑在独立的
 *   serviceExt 进程里，既没有 ArkWeb（拿不到 localStorage 的实时数据），
 *   `BackupExtensionContext.filesDir` 是否与 UIAbilityContext.filesDir 完全一致
 *   也无从在本机验证——让 UIAbility 侧（确定拿到 `haps/entry/files`）写文件，
 *   把「路径不确定性」这一整类问题消灭在源头。
 * - 不在这里写「待恢复」标记文件：恢复的识别改由壳侧用「fishnote-state/cloud-meta.json
 *   记录的写入指纹」与盘上 latest.json 的实测 mtime/size/cat 比对得出，同样零风险。
 *
 * ## 触发时机（重要，决定「能看到什么」）
 * 云备份/克隆由系统在满足条件时自行调度（典型为熄屏 + 充电 + WLAN），**应用无法主动触发**；
 * 因此 latest.json 的新鲜度 = 用户最后一次使用鱼记时的自动快照时刻（退后台 / pagehide /
 * 每 5 分钟 / 页面加载完成都会写一次），而不是云备份发生的那一刻。
 *
 * ## 调试
 * 官方《应用数据备份恢复验证指导》给的验证路径是「数据克隆」应用（两部真机，
 * 旧机选"这是旧设备"→ 新机选"这是新设备"→ 勾选「应用及数据」里的鱼记）。
 * 若迁移结果显示「仅克隆应用，不迁移数据」，先看下面 onBackup 的 hilog，
 * 再看 `fishnote/Backup` 域日志，最后核对本文件与 backup_config.json / module.json5 三处注册。
 */
import { BackupExtensionAbility, BundleVersion } from '@kit.CoreFileKit'
import { hilog } from '@kit.PerformanceAnalysisKit'

const DOMAIN = 0x0000
const TAG = 'FishNoteBackup'

export default class FishNoteBackupExtension extends BackupExtensionAbility {
  /**
   * 数据备份准备阶段，**迁移备份数据前**回调。
   * 这里只记日志：真正要备份的文件已由壳侧写好，框架随后按 includes 搬运。
   * 日志用于对照官方排错指引（「仅克隆应用，不迁移数据」= 本回调未按规范执行）。
   */
  async onBackup(): Promise<void> {
    hilog.info(DOMAIN, TAG, 'onBackup ok (payload prepared by Index.ets -> fishnote-cloud/latest.json)')
  }

  /**
   * 数据恢复阶段，**备份数据迁移完成后**回调（即 includes 里的文件已经落到沙箱原位）。
   * 这里只记日志并留下 bundleVersion 证据；「发现一次外部恢复」由壳侧指纹比对完成。
   *
   * 注意：官方明确 `onRestore` 是同步接口、内部异步操作必须同步等待；本实现不做异步操作，
   * 因此不引入任何等待风险。
   */
  async onRestore(bundleVersion: BundleVersion): Promise<void> {
    // bundleVersion.name 前缀为 "0.0.0.0" 表示 HarmonyOS → HarmonyOS NEXT 的迁移场景
    const name = bundleVersion?.name ?? ''
    const code = bundleVersion?.code ?? 0
    const fromLegacy = name.startsWith('0.0.0.0')
    hilog.info(DOMAIN, TAG, 'onRestore ok name=%{public}s code=%{public}d legacyScenario=%{public}s',
      name, code, fromLegacy.toString())
  }
}
