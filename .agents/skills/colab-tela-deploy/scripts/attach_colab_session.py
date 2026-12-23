from datetime import datetime, timedelta, timezone
import sys
from colab_cli.common import state
from colab_cli.state import SessionState

session_name = sys.argv[1] if len(sys.argv) > 1 else "tela-gpu"
assignments = state.client.list_assignments()
if not assignments:
    raise SystemExit("No active Colab assignments found on server.")

a = assignments[0]
rpi = a.runtime_proxy_info
expires = datetime.now(timezone.utc) + timedelta(seconds=rpi.token_expires_in_seconds)
sess = SessionState(
    name=session_name,
    token=rpi.token,
    url=rpi.url,
    endpoint=a.endpoint,
    token_expires_at=expires,
    variant=a.variant.name,
    accelerator=a.accelerator.value if a.accelerator else "NONE",
    machine_shape=a.machine_shape.name,
)
state.store.add(sess)
print(f"ATTACHED: {sess.name} -> {sess.endpoint} ({sess.accelerator})")
