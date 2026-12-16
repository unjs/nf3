// Regression fixture: two installs of the same vendoring package version (one nested in another package).
import top from "@fixture/vendored-mv";
import nested from "@fixture/vendored-mv-dup";

export default { top, nested };
