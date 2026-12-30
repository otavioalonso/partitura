import { loadScoreFile } from './toolkit';

for (const path of process.argv.slice(2)) {
  const s = await loadScoreFile(path);
  const perStaff = new Map<number, number>();
  for (const n of s.notes) perStaff.set(n.staff, (perStaff.get(n.staff) ?? 0) + 1);
  console.log(`\n${path}\n  "${s.title}" by ${s.composer} | tempo ${s.tempoQpm} | staves ${s.staves}`);
  console.log(`  measures ${s.measures.length}, events ${s.events.length}, notes ${s.notes.length}, per staff ${JSON.stringify([...perStaff])}`);
  console.log(`  grace ${s.notes.filter((n) => n.grace).length}, ornament ${s.notes.filter((n) => n.ornament).length}, arpeggio events ${s.events.filter((e) => e.arpeggio).length}`);
  console.log(`  jumps ${JSON.stringify(s.jumps.map((j) => [s.measures[j.fromMeasure].label, s.measures[j.toMeasure].label]))}`);
  console.log(`  measure lengths ${[...new Set(s.measures.map((m) => m.durBeats))].join(', ')}`);
  for (const ev of s.events.slice(0, 8)) {
    console.log(`   beat ${ev.beat.toFixed(2)} m${s.measures[ev.measure].label}: ${ev.notes.map((i) => `${s.notes[i].pitch}/s${s.notes[i].staff}`).join(' ')}`);
  }
  const empty = s.measures.filter((m) => m.firstEvent === m.endEvent).length;
  console.log(`  empty measures ${empty}`);
}
