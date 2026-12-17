use kuriergepaeck_poc::session::{self, Command, Event, Start};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct BrowserSession {
    commands: async_channel::Sender<Command>,
}

#[wasm_bindgen]
impl BrowserSession {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        let (commands, _) = async_channel::bounded(8);
        Self { commands }
    }

    pub fn begin(&mut self, start: &str, callback: js_sys::Function) -> Result<(), JsValue> {
        let start =
            serde_json::from_str::<Start>(start).map_err(|_| JsValue::from_str("invalid_input"))?;
        let (commands, receiver) = async_channel::bounded(8);
        self.commands = commands;
        wasm_bindgen_futures::spawn_local(async move {
            let emit = |event: Event| {
                if let Ok(event) = serde_json::to_string(&event) {
                    let _ = callback.call1(&JsValue::NULL, &JsValue::from_str(&event));
                }
            };
            let reason = session::run(start, receiver, emit).await;
            emit(Event::Closed { reason });
        });
        Ok(())
    }

    pub fn submit(&self, command: &str) -> bool {
        serde_json::from_str(command).is_ok_and(|command| self.commands.try_send(command).is_ok())
    }
}
