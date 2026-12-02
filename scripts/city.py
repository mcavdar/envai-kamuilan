import requests
from pymongo import MongoClient
import time
mongo = MongoClient("mongodb://localhost:27017")
db = mongo["ilanlar_db"]

jobs = db["jobs"]

OLLAMA_URL = "https://omniroute.envai.tr/v1/responses"
OLLAMA_MODEL = "groq/qwen/qwen3.8-27b"


def find_location(extract_result):
    first_posting = extract_result["job_postings"][0]
    time.sleep(5)
    prompt = f"""
You are extracting the location of a job announcement.

The announcement is from one organization, and all job postings
in this announcement are assumed to have the same location.

Organization:
{extract_result.get("organization_name")}

Announcement title:
{extract_result.get("announcement_title")}

Job title:
{first_posting.get("job_title")}

Job description:
{first_posting.get("job_description")}

Application details:
{extract_result.get("application_details")}

Contact information:
{extract_result.get("contact_information")}

Find the location where this job is located.

Return ONLY the location in this format:
City, District

For example:
Hatay, Reyhanlı

If the location cannot be determined reliably, return exactly:
NONE
"""

    response = requests.post(
        OLLAMA_URL,
        json={
            "model": OLLAMA_MODEL,
            "input": prompt,
            "stream": False,
        },
        timeout=120,
    )
#    print(response.status_code)
#    print(response.text)
    response.raise_for_status()

    location = response.json()["output_text"].strip()

    if location.upper() == "NONE":
        return None

    return location


for job in jobs.find():
    extract_result = job.get("extract_result")
    if not extract_result:
        continue
    postings = extract_result.get("job_postings", [])
    if not postings:
        continue
    # First posting only
    first_posting = postings[0]
    # Already has a location -> don't call LLM
    if first_posting.get("location") is not None:
        continue
    location = find_location(extract_result)
    print(
        job["_id"],
        "|",
        extract_result.get("organization_name"),
        "|",
        first_posting.get("job_title"),
        "=>",
        location
    )
    # LLM couldn't determine location
    if not location:
        continue
    # Apply same location to ALL postings
    for posting in postings:
        posting["location"] = location
    jobs.update_one(
        {"_id": job["_id"]},
        {
            "$set": {
                "extract_result.job_postings": postings
            }
        }
    )
