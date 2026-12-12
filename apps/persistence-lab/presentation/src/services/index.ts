import { SingletonServices } from 'wdc-cube'

import { LabService } from './LabService'

export function registerServices() {
    SingletonServices.add(LabService.INSTANCE)
}

export { LabService, type RunAnswer } from './LabService'
