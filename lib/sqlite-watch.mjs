import { watch } from 'node:fs';
import { basename, dirname } from 'node:path';

export function watchSqlite(dbPath, onChange) {
  const name = basename(dbPath);
  let timer;
  const directory = watch(dirname(dbPath), { persistent: false }, (_type, file) => {
    if (file && file !== name && file !== `${name}-wal`) return;
    clearTimeout(timer);
    timer = setTimeout(onChange, 60);
  });
  const close = () => {
    clearTimeout(timer);
    directory.close();
  };
  directory.on('error', error => {
    close();
    onChange(error);
  });
  return close;
}
