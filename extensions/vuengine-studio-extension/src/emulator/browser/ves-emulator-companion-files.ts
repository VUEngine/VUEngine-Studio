import { EmulatorCompanionFiles } from 'vueport-core/lib/browser/emulator-companion-files';
import { EmulatorCompanionLocation } from 'vueport-core/lib/common/emulator-sram';
import { VueportStorage } from 'vueport-core/lib/common/emulator-host';

// companion files like saves always live next to the ROM
export class VesEmulatorCompanionFiles extends EmulatorCompanionFiles {

    constructor(
        storage: VueportStorage,
        protected readonly configRoot: () => string | undefined,
    ) {
        super(storage, () => EmulatorCompanionLocation.ROM);
    }

    override globalMacros(): string {
        const root = this.configRoot();
        return root === undefined
            ? super.globalMacros()
            : this.storage.join(root, 'macros.vueport-macros.json');
    }
}
