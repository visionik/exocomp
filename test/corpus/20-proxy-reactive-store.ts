// 20: Reactive observable state store using Proxy + Reflect + Proxy.revocable
const events: string[] = [];

function createStore(initial: any) {
  return Proxy.revocable(initial, {
    get(target, key) {
      return Reflect.get(target, key);
    },
    set(target, key, val) {
      const prev = Reflect.get(target, key);
      if (prev !== val) {
        events.push(`set:${key}:${prev}->${val}`);
      }
      return Reflect.set(target, key, val);
    },
    deleteProperty(target, key) {
      events.push(`del:${key}`);
      return Reflect.deleteProperty(target, key);
    },
    has(target, key) {
      events.push(`has:${key}`);
      return Reflect.has(target, key);
    },
  });
}

const { proxy: store, revoke } = createStore({ count: 0, user: "guest", temp: 1 });
store.count = 1;
store.count = 1; // no-op change
store.user = "ada";
const hasUser = "user" in store;
delete store.temp;
const snapshot = { count: store.count, user: store.user, hasUser, keys: Object.keys(store) };
revoke();

let revokedBlocked = false;
try {
  store.count = 99;
} catch (e) {
  revokedBlocked = e instanceof TypeError;
}

return { snapshot, events, revokedBlocked };
