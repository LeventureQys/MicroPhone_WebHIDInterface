"""A separate challenge with evidence about the source, without prescribing actions."""
import sys
import probe
from common import factory, read, write, digest

def main():
    folder=probe.HERE/"symptoms"
    folder.mkdir(exist_ok=True)
    cases=[
        ("clear_noise","请帮我修一下这段解说。机箱转的时候，字下面有连续的沙声。我把机箱关掉重新录，沙声没了，主讲的字听着还是缩在后面。",0),
        ("noise","请帮我修一下这段解说。机箱转的时候，字下面有连续的沙声。我把机箱关掉重新录，沙声没了，主讲的字听着就挺舒服。",0),
        ("clear_noise","这条口播有两个毛病。空调已经停的那一截，旁白依然像隔层布，在背景后面。开着的那一截还多了一层嗡声，整个句子里都听得到。麻烦处理一下。",0),
        ("clear","这条口播像隔层布，旁白在背景后面。空调已经停了，整条底下是干净的，帮我修一下。",0),
        ("body_comp","这段旁白一直单薄，高处的光泽我喜欢。但有的字一下蹦出来，下一个字又缩没了，听众来回拧音量。麻烦照顾一下。",0),
        ("body","这段旁白一直单薄，高处的光泽我喜欢。有的字一下蹦出来，下一个字又缩回去，这个起伏是我刻意演的，我很满意。麻烦照顾一下。",0),
        ("body_comp","回放里人声下面像少了点肉；另外观众跟我说讲同一句话得调好几回音量。上面那层明亮感刚刚好，你帮我听着调整一下。",1),
        ("body","回放里人声下面像少了点肉。观众说一句话从头到尾的强弱听着很自然，上面那层明亮感也刚刚好，你帮我听着调整一下。",1)]
    rows=[dict(id=f"sym-{i:02}",group="symptom",text=t,state={**factory(),"comp.Enable":state},goal={"task":g})
          for i,(g,t,state) in enumerate(cases,1)]
    file=folder/"cases.jsonl"
    if file.exists():assert read(file)==rows
    else:write(file,rows)
    print("Symptom cases SHA256",digest(file),flush=True)
    probe.HERE=folder
    for name in sys.argv[1:]:probe.run(name)

if __name__=="__main__":main()
