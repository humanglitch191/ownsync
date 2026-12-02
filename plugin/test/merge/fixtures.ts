export const fixtures=[
 ['end lines','A\n','A\nB\n','A\nC\n',['A\nB\nC\n','A\nC\nB\n'],false],
 ['word extension','','cat','catch',['catch'],false],
 ['intentional deletion','go now','go','go now please',['go','go now please'],true],
 ['move and edit','A\nB\nC\n','B\nC\nA\n','A!\nB\nC\n',['B\nC\nA!\n'],false],
 ['delete paragraph','A\n\nB\n\nC','A\n\nC','A\n\nB!\n\nC',['A\n\nC','A\n\nB!\n\nC'],true],
 ['same tick','- [ ] red','- [x] red','- [x] red',['- [x] red'],false],
 ['two tasks','- [ ] a\n- [ ] b','- [x] a\n- [ ] b','- [ ] a\n- [x] b',['- [x] a\n- [x] b'],false],
 ['yaml','---\na: 1\nb: 2\n---','---\na: 3\nb: 2\n---','---\na: 1\nb: 4\n---',['---\na: 3\nb: 4\n---'],false],
 ['table','| a | b |','| x | b |','| a | y |',['| x | y |'],false],
 ['code indent','    one\n    two\n','  one\n    two\n','    one\n    TWO\n',['  one\n    TWO\n'],false],
 ['unicode','☕ café 👩‍💻','🍵 café 👩‍💻','☕ café 🧑‍💻',['🍵 café 🧑‍💻'],false],
 ['no newline','one\r\ntwo','ONE\r\ntwo','one\r\nTWO',['ONE\r\nTWO'],false],
 ['repeated','x\nx\n','x\n','x\ny\n',['y\n'],false], // mine explicitly deleted first x
 ['two edits plus clash','Mon at ten.','Fri at ten.','Tue at noon.',['Fri at noon.','Tue at noon.'],true],
 ['code fence','```js\na()\n```','```ts\na()\n```','```js\nb()\n```',['```ts\nb()\n```'],false]];
