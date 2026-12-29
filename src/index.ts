// Public API surface of nodehomematic.
//
// Only the facade + its public types are exported here; transport, central and
// model internals stay private to keep the published surface small and stable.

export { LIBRARY_NAME } from './support/version.js';

export { Homematic } from './api/homematic.js';
export { BackendUnavailableError, LoginBackoffError } from './support/errors.js';
export type {
  HomematicOptions,
  HomematicCallback,
  HomematicCredentials,
  HomematicCache,
} from './api/homematic.js';

export { HM_DELETE_FLAGS } from './api/types.js';
export type {
  HmCcuInfo,
  HmGroup,
  HmGroupCreate,
  HmGroupMember,
  HmGroupUpdate,
  HmInstallModeKind,
  HmInstallModeRequest,
  HmInterfaceInfo,
  HmRadioGateway,
  HmServiceMessage,
  HmDevice,
  HmChannel,
  HmChannelLink,
  HmChannelLinkState,
  HmCustomLinkProfile,
  HmDeviceRename,
  HmInboxConfirm,
  HmAlarmAcknowledge,
  HmLink,
  HmLinkPressAction,
  HmLinkProfile,
  HmKeyEventParameter,
  HmDiagnosisSection,
  HmKeyCentralLink,
  HmKeyChannelClientState,
  HmKeyChannelDiagnosis,
  HmKeyChannelXmlRpc,
  HmKeyDeviceMaintenance,
  HmKeyEventDiagnosis,
  HmKeyInterfaceClientState,
  HmKeyParameterClientState,
  HmKeyRegaChannel,
  HmKeyRegaDatapoint,
  HmKeyRegaDiagnosis,
  HmKeyProgramReference,
  HmKeyRegaProgram,
  HmKeyRegaState,
  HmParamsetValues,
  HmKeyEventProgram,
  HmKeyEventProgramInput,
  HmKeyEventProgramResult,
  HmNamedObject,
  HmRenameDeviceOptions,
  HmRoom,
  HmSwitchLinkActions,
  HmSwitchLinkProfile,
  HmDataPoint,
  HmValue,
  HmConfigParam,
  HmChannelConfig,
  DataPointRef,
  HmCustomEntity,
  HmClimate,
  HmSwitch,
  HmLight,
  HmCover,
  HmLock,
  HmSysVar,
  HmProgram,
} from './api/types.js';

export type {
  HomematicEventMap,
  ValueChangedEvent,
  ValueUnreadEvent,
  ValueConfirmedEvent,
  DeviceEvent,
  DeviceUpdatedEvent,
  ConnectionEvent,
} from './api/events.js';
