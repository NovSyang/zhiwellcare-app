import {
  DeviceCapabilityTag, resolveDeviceModel, tagsSatisfy, type SensorDevice,
  type SensorRuntimeSnapshot, type TrainingRecordDeviceSnapshot,
} from '@/shared/core'
import { catalogService } from './MiniServices'
import { isMiniTrainingGameId } from './TrainingGames'

/** 按已验证的姿态协议匹配目录型号，广播名用于区分同协议的不同型号。 */
export async function getTrainingOffers(device?: SensorDevice, orientationProtocol?: SensorRuntimeSnapshot['orientationProtocol']) {
  const games = (await catalogService.listAllGames()).filter(({ gameId }) => isMiniTrainingGameId(gameId))
  const unavailable = () => games.map((game) => ({ game, device: null }))
  if (!games.length || !device) return unavailable()
  const models = (await catalogService.listDeviceModels()).filter(({ protocol }) => protocol === (orientationProtocol ?? 'bs-bt91'))
  if (orientationProtocol === 'dongjing' && models.length === 0) {
    // 线上目录尚未配置型号时，已验证的 DongJing 仅按姿态能力匹配已上架训练。
    const snapshot: TrainingRecordDeviceSnapshot = {
      modelId: 'dongjing-imu', modelName: 'DongJing-S/N', capabilityTags: [DeviceCapabilityTag.PostureSensor],
    }
    return games.map((game) => ({
      game, device: tagsSatisfy([DeviceCapabilityTag.PostureSensor], game.requiredTags) ? snapshot : null,
    }))
  }
  const model = resolveDeviceModel(models, device) ?? (models.length === 1 ? models[0] : null)
  if (!model) return unavailable()
  const matching = await catalogService.listModelGames(model)
  const ids = new Set(matching.map(({ gameId }) => gameId))
  const snapshot: TrainingRecordDeviceSnapshot = { modelId: model.modelId, modelName: model.name, capabilityTags: [...model.capabilityTags] }
  return games.map((game) => ({ game, device: ids.has(game.gameId) ? snapshot : null }))
}
